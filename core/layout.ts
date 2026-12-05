import type { CabinetModule, PanelDef, PanelKind } from './module';
import { cabinetScope, evaluateCabinet, type EvalContext } from './cabinet';
import { ORIENT_AXES, aabbSize3d, evalPanelCenter, type FaceAxes } from './pose';

export type Role = 'side' | 'horizontal' | 'front' | 'toekick';

// 柜体实例放置（spec §2.3，项目 format v4）；T2 只占位，T5 实例变换填充
export interface CabinetInstance { x: number; y: number; z: number; rotY: 0 | 90 | 180 | 270 }

export interface EntityPlacement {
  entityId: string;                  // spec §5.2：qty=1 → {cabinetId}/{panelId}；qty>1 → #1/#2…
  panelId: string;                   // 裸板件 id（spec §3.1/§5.2：柜前缀只加在 entityId 上）
  located: boolean;
  poseSource: 'explicit' | 'convention' | 'none';
  role: Role | 'unknown';
  center: [number, number, number];  // 世界坐标 mm（原点=柜体外框左后下角）
  size3d: [number, number, number];  // [dx, dy, dz] 世界轴对齐包围盒（explicit 按 faceAxes 算，legacy 按角色轴映射）
  kind: PanelKind;                   // 语义角色（spec §5）：模块 kind ?? 命名推导 ?? 'deco'
  faceAxes: FaceAxes;                // 三根带符号世界单位轴（spec §2.2 孔位钩子；T5 做实例变换）
  cabinetInstance?: CabinetInstance; // spec §2.3：透传实例位姿；layout 输出模块局部值时未填，view 经 applyInstanceToPlacement 回填
  poseError?: string;
}

// M2 约定常数
const TOE_RECESS = 50;               // 踢脚立面前倾内缩量（z 向）
const DOOR_GAP = 1.5;                // 门板外盖边缝（单边）
const SHELF_SIDE_GAP = 0.5;          // 层板格内侧向装配间隙（单边，与模块公式 -1 对应）

// spec §5.1 轴映射（按角色类定轴，禁止按尺寸大小重排 L/W）：
//   side（竖板类）  L→Y W→Z T→X；horizontal（水平板类） L→X W→Z T→Y
//   front（立面板类）L→Y W→X T→Z；toekick（踢脚类）    L→X W→Y T→Z
function size3dFor(role: Role, L: number, W: number, T: number): [number, number, number] {
  switch (role) {
    case 'side':       return [T, L, W];
    case 'horizontal': return [L, T, W];
    case 'front':      return [W, L, T];
    case 'toekick':    return [L, W, T];
  }
}

// id / at 命名约定 → 角色类与约定名。返回 null 表示不命中任何约定。
const CONVENTIONS: { re: RegExp; role: Role; name: string }[] = [
  { re: /^side_left$/,       role: 'side',       name: 'side_left' },
  { re: /^side_right$/,      role: 'side',       name: 'side_right' },
  { re: /^middle|^divider/,  role: 'side',       name: 'middle' },
  { re: /^bottom$/,          role: 'horizontal', name: 'bottom' },
  { re: /^top$/,             role: 'horizontal', name: 'top' },
  { re: /^stretcher/,        role: 'horizontal', name: 'stretcher' },
  { re: /^shelf/,            role: 'horizontal', name: 'shelf' },
  { re: /^back$/,            role: 'front',      name: 'back' },
  { re: /^door/,             role: 'front',      name: 'door' },
  { re: /^toekick|^toe|^kick/, role: 'toekick',  name: 'toekick' },
];

function matchConvention(idOrAt: string): { role: Role; name: string } | null {
  for (const c of CONVENTIONS) if (c.re.test(idOrAt)) return { role: c.role, name: c.name };
  return null;
}

// 语义 kind 推导（spec §5）：模块 kind ?? 命名约定推导 ?? 'deco'（bottom/top/stretcher 与其余定位板、未定位板一律 deco）
const KIND_RULES: [RegExp, PanelKind][] = [
  [/^side_|^middle|^divider/, 'side'],
  [/^back/, 'back'],
  [/^door/, 'door'],
  [/^toekick|^toe|^kick/, 'toekick'],
  [/^shelf/, 'shelf'],
];
function deriveKind(pd: PanelDef, bareId: string): PanelKind {
  if (pd.kind) return pd.kind;
  for (const [re, k] of KIND_RULES) if (re.test(bareId)) return k;
  return 'deco';
}

// legacy/约定分支的规范有符号基（spec §2.2）：side→(+Y,+Z,+X) horizontal→(+X,+Z,−Y)
// front→(+Y,−X,+Z) toekick→(+X,+Y,+Z)；unknown（未定位）取 upright 基
const ROLE_AXES: Record<Role, FaceAxes> = {
  side: ORIENT_AXES.side,
  horizontal: ORIENT_AXES.horizontal,
  front: ORIENT_AXES.front,
  toekick: ORIENT_AXES.upright,   // l̂=+X ŵ=+Y t̂=+Z
};
function faceAxesFor(role: Role | 'unknown'): FaceAxes {
  return role === 'unknown' ? ORIENT_AXES.upright : ROLE_AXES[role];
}

interface Dims { L: number; W: number; T: number }
interface Frame { K: number; S: number; G: number; BH: number; toeH: number }

// 约定名 → 世界中心（公式见任务简报/spec §5；x/y/z 为中心，原点=外框左后下角）
function conventionCenter(
  name: string, index: number, qty: number, d: Dims, f: Frame, hasMiddle: boolean,
  bay: 'left' | 'right' | undefined,
): [number, number, number] | undefined {
  const { K, S, G, BH, toeH } = f;
  // 多件分摆只对 door/shelf 有定义；其余角色 qty>1 → undefined（报错，不静默叠放）
  if (qty > 1 && name !== 'door' && name !== 'shelf') return undefined;
  switch (name) {
    case 'side_left':  return [BH / 2, G - d.L / 2, S / 2];
    case 'side_right': return [K - BH / 2, G - d.L / 2, S / 2];
    case 'bottom':     return [K / 2, toeH + BH / 2, S / 2];
    case 'top':        return [K / 2, G - BH / 2, S / 2];
    case 'stretcher':  return [K / 2, G - BH / 2, S - d.W / 2];        // 柜顶前缘平放
    case 'back':       return [K / 2, (G + toeH) / 2, d.T / 2];       // 侧板跨度 [toeH, G] 内居中（fixtures 锚点；地柜 390 / 吊柜 360）
    case 'middle':     return [K / 2, toeH + BH + (G - toeH - 2 * BH) / 2, S / 2];
    case 'toekick':    return [K / 2, d.W / 2, TOE_RECESS + d.T / 2];   // 底部内缩
    case 'door': {
      const y = toeH + DOOR_GAP + d.L / 2;
      const z = S + d.T / 2;                                           // 外盖门板贴前立面之外
      if (qty === 1) return [K / 2, y, z];
      if (qty === 2) {
        const slot = bay === 'right' ? 1 : index - 1;                  // bay 键优先，否则按 #序左→右
        return [slot === 0 ? K / 4 : (3 * K) / 4, y, z];
      }
      return undefined;                                                // door qty>2 分摆未定义
    }
    case 'shelf': {
      const x = K / 2;
      const z = d.W / 2;                                               // 贴背（模块公式 W=S-10 决定）
      if (hasMiddle) {
        // 双格：每格一块同高度（GPT 反例实锤——左右格归属，不是上下两层）
        const bayW = (K - 3 * BH) / 2;                                 // 单格净宽
        const y = toeH + BH + (G - toeH - 2 * BH) / 2;
        const slot = bay === 'right' ? 1 : bay === 'left' ? 0 : index - 1;
        // 格内水平居中：格内 span [BH, BH+bayW] / [K-BH-bayW, K-BH]，层板短 1mm 左右各留 0.5
        return [slot === 0 ? BH + bayW / 2 : K - BH - bayW / 2, y, z];
      }
      if (qty > 1) {
        // 无中竖板：净空竖向均分（净高 G-toeH-2*BH，第 i 件自下而上）
        const clearH = G - toeH - 2 * BH;
        return [x, toeH + BH + (index - 0.5) * (clearH / qty), z];
      }
      return [x, toeH + BH + (G - toeH - 2 * BH) / 2, z];              // 缺省 = 净空中位
    }
  }
  return undefined;
}

export function layoutCabinet(
  mod: CabinetModule, cabinetId: string,
  overrides: Record<string, number>, ctx: EvalContext,
): EntityPlacement[] {
  // R25-1：位姿求值与尺寸/validatePanelPoses 共用同一 cabinetScope（spec §2.1），
  // 禁止另组合并逻辑——同名符号在同一块板上只取一个有效值
  const P = cabinetScope(mod, overrides, ctx, cabinetId);

  const panels = evaluateCabinet(mod, cabinetId, overrides, ctx);

  // 踢脚高从侧板推：toeH = G - 侧板.length（侧板竖放 L 沿 Y 且顶到 G），不硬编码 60
  const sidePanel = panels.find(p => matchConvention(p.panelId.slice(cabinetId.length + 1))?.name === 'side_left')
    ?? panels.find(p => matchConvention(p.panelId.slice(cabinetId.length + 1))?.name === 'side_right');
  const frame: Frame = {
    K: P.K!, S: P.S!, G: P.G!, BH: P.BH!,
    toeH: sidePanel ? P.G! - sidePanel.length : 0,
  };
  const hasMiddle = panels.some(p => matchConvention(p.panelId.slice(cabinetId.length + 1))?.name === 'middle');

  const out: EntityPlacement[] = [];
  for (const p of panels) {
    const bareId = p.panelId.slice(cabinetId.length + 1);
    const pd = mod.panels[p.panelIndex]!;
    const pose = p.pose ?? {};
    const at = pose.at;
    const bay = pose.bay === 'left' || pose.bay === 'right' ? pose.bay : undefined;
    const kind = deriveKind(pd, bareId);
    const d: Dims = { L: p.length, W: p.width, T: p.thickness };

    // 定位四级优先级（spec §2.1）：1 explicit pose.center → 2 legacy pose 仅 at/bay → 3 id 命名约定 → 4 未定位（合法）

    // 1. explicit pose.center：逐实体求值（evaluateCabinet 内 validatePanelPoses 已校验，此处不再二次校验）
    if (pd.pose?.center) {
      const axes = ORIENT_AXES[pd.pose.orient!];   // orient 必有——schema 加载即校验
      for (let i = 1; i <= p.qty; i++) {
        const entityId = p.qty === 1 ? p.panelId : `${p.panelId}#${i}`;
        out.push({
          entityId, panelId: bareId, located: true, poseSource: 'explicit', role: 'unknown',
          center: evalPanelCenter(pd, p, i, p.qty, P),
          size3d: aabbSize3d(d.L, d.W, d.T, axes),   // explicit 不再走角色轴映射
          kind, faceAxes: axes,                      // 模块局部轴基；实例变换 T5 做
        });
      }
      continue;
    }

    // 2–4. legacy at/bay 与命名约定（M2 行为逐字节不变）
    let conv = matchConvention(bareId);
    let poseSource: EntityPlacement['poseSource'] = conv ? 'convention' : 'none';
    let poseError: string | undefined;

    if (at !== undefined) {
      poseSource = 'explicit';
      const atConv = matchConvention(at);
      if (!atConv) {
        // 显式 pose 非法 → 标错，不静默回退
        poseError = `显式 pose 的 at 值不认识: ${at}`;
        conv = null;
      } else {
        conv = atConv;
      }
    }

    const role: Role | 'unknown' = conv?.role ?? 'unknown';
    const size3d = conv ? size3dFor(role as Role, d.L, d.W, d.T) : ([d.L, d.W, d.T] as [number, number, number]);

    for (let i = 1; i <= p.qty; i++) {
      const entityId = p.qty === 1 ? p.panelId : `${p.panelId}#${i}`;
      const base: EntityPlacement = { entityId, panelId: bareId, located: false, poseSource, role,
        center: [0, 0, 0], size3d, kind, faceAxes: faceAxesFor(role) };

      if (poseError) { out.push({ ...base, poseError }); continue; }
      if (!conv) { out.push(base); continue; }   // 未定位（poseSource 已为 none/explicit）

      let center = conventionCenter(conv.name, i, p.qty, d, frame, hasMiddle, bay);
      if (!center) {
        // door/shelf 超表分摆，或非 door/shelf 角色多件 → 未定位并报错，不静默叠放
        out.push({ ...base, poseError: '该角色的多件分摆未定义' });
        continue;
      }
      out.push({ ...base, located: true, center });
    }
  }
  return out;
}
