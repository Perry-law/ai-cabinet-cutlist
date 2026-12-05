import { evaluate, FormulaError } from './formula';
import { EvalError, type Panel, type PanelIssue } from './cabinet';
import type { CabinetModule, Orient, PanelDef } from './module';
import type { CabinetPose } from './store';
import type { EntityPlacement } from './layout';

export type Vec3 = [number, number, number];
export interface FaceAxes { l: Vec3; w: Vec3; t: Vec3 }   // 三根带符号世界单位轴（局部原点=板中心，正厚面=+t̂；spec §2.2）

// T1 注释表的运行时版（spec §2.2 钉死；l̂×ŵ=t̂ 右手系，无反射；新增枚举值必须同步补 faceAxes 往返测试）
export const ORIENT_AXES: Record<Orient, FaceAxes> = {
  upright:        { l: [1, 0, 0],  w: [0, 1, 0],  t: [0, 0, 1] },
  horizontal:     { l: [1, 0, 0],  w: [0, 0, 1],  t: [0, -1, 0] },
  front:          { l: [0, 1, 0],  w: [-1, 0, 0], t: [0, 0, 1] },
  side:           { l: [0, 1, 0],  w: [0, 0, 1],  t: [1, 0, 0] },
  endlcap:        { l: [0, 0, 1],  w: [0, 1, 0],  t: [-1, 0, 0] },
  front_rev:      { l: [0, 1, 0],  w: [1, 0, 0],  t: [0, 0, -1] },
  horizontal_rev: { l: [1, 0, 0],  w: [0, 0, -1], t: [0, 1, 0] },
  upright_rev:    { l: [1, 0, 0],  w: [0, -1, 0], t: [0, 0, -1] },
  endlcap_rev:    { l: [0, 0, 1],  w: [0, -1, 0], t: [1, 0, 0] },
  side_rev:       { l: [0, 1, 0],  w: [0, 0, -1], t: [-1, 0, 0] },
};

// rotY 整数 cos/sin 表，禁 Math.cos（浮点尾差撞 1e-6 钉板；spec §2.3）
const ROTY_INT: Record<number, [number, number]> = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] };
export function rotateYAxis([x, y, z]: Vec3, rotY: 0 | 90 | 180 | 270): Vec3 {
  const [c, s] = ROTY_INT[rotY]!;
  return [c * x + s * z + 0, y + 0, -s * x + c * z + 0];   // +0 归一化 −0（钉板值无符号零歧义）；spec §2.3 钉死公式
}

// 世界轴对齐包围盒全尺寸 [dx, dy, dz]（spec §2.3：core 算好给 UI，UI 不另算坐标；
// dx = L·|l̂x|+W·|ŵx|+T·|t̂x|，dy/dz 同理——与 M2 size3d 全尺寸口径一致，半长 hx=dx/2）
export function aabbSize3d(L: number, W: number, T: number, axes: FaceAxes): Vec3 {
  const h = (li: number, wi: number, ti: number): number =>
    L * Math.abs(li) + W * Math.abs(wi) + T * Math.abs(ti);
  return [
    h(axes.l[0], axes.w[0], axes.t[0]),
    h(axes.l[1], axes.w[1], axes.t[1]),
    h(axes.l[2], axes.w[2], axes.t[2]),
  ];
}

// 保留符号最后注入，不可被覆盖（spec §2.1 符号表第 4 级）；qty>1 再注入 [PI]=1-based 序号/[PN]=总数
export function panelPoseScope(
  base: Record<string, number>, p: Panel, index: number, qty: number,
): Record<string, number> {
  return {
    ...base,
    PL: p.length, PW: p.width, PT: p.thickness,
    ...(qty > 1 ? { PI: index, PN: qty } : {}),
  };
}

// 求值顺序（spec §2.1）：本板 L/W/T 已由 evaluateCabinet 求值进 p，center 三分量可引用 [PL]/[PW]/[PT]
// 逐分量求值：非有限数/DIV_ZERO/UNKNOWN_PARAM → EvalError，字段级定位到 panels.{defIndex}.pose.center.x/y/z
export function evalPanelCenter(
  pd: PanelDef, p: Panel, index: number, qty: number, base: Record<string, number>,
): Vec3 {
  const scope = panelPoseScope(base, p, index, qty);
  const out: Vec3 = [0, 0, 0];
  const issues: PanelIssue[] = [];
  (['x', 'y', 'z'] as const).forEach((k, i) => {
    try {
      const v = evaluate(pd.pose!.center![k], scope);
      if (!Number.isFinite(v))
        issues.push({ panelId: p.panelId, field: `panels.${p.panelIndex}.pose.center.${k}`, message: `中心分量 ${k} 非有限数：${v}` });
      out[i] = v;
    } catch (e) {
      issues.push({ panelId: p.panelId, field: `panels.${p.panelIndex}.pose.center.${k}`,
        message: e instanceof FormulaError ? `${e.code}: ${e.message}` : String(e) });
    }
  });
  if (issues.length) throw new EvalError(issues);
  return out;
}

// 柜体实例变换（spec §2.3）：p_world = R(rotY)·p + (x,y,z)，先旋转后平移；ROTY_INT 整数表禁 Math.cos
export function applyInstancePoint([x, y, z]: Vec3, inst: CabinetPose): Vec3 {
  const [c, s] = ROTY_INT[inst.rotY]!;
  return [c * x + s * z + inst.x, y + inst.y, -s * x + c * z + inst.z];
}

// 实体 placement 施加实例变换：center 逐点变换、faceAxes 三轴 rotateYAxis、
// size3d 世界 AABB 在 rotY=90/270 交换 hx/hz（0/180 不变）；cabinetInstance 回填（spec §2.3）
export function applyInstanceToPlacement(e: EntityPlacement, inst: CabinetPose): EntityPlacement {
  const quarter = inst.rotY === 90 || inst.rotY === 270;
  return {
    ...e,
    center: applyInstancePoint(e.center, inst),
    faceAxes: { l: rotateYAxis(e.faceAxes.l, inst.rotY), w: rotateYAxis(e.faceAxes.w, inst.rotY), t: rotateYAxis(e.faceAxes.t, inst.rotY) },
    size3d: quarter ? [e.size3d[2]!, e.size3d[1]!, e.size3d[0]!] : [...e.size3d],
    cabinetInstance: { ...inst },
  };
}

// evaluateCabinet 末尾调用（spec §7 二级政策：运行时求值错误 → 命令拒绝，与尺寸求值失败同通道）
export function validatePanelPoses(
  mod: CabinetModule, cabinetId: string, scope: Record<string, number>, panels: Panel[],
): void {
  const issues: PanelIssue[] = [];
  for (const [i, pd] of mod.panels.entries()) {
    const center = pd.pose?.center;
    if (!center) continue;
    const p = panels.find(x => x.panelId === `${cabinetId}/${pd.id}`);
    if (!p) continue;   // 该板尺寸求值已失败，evaluateCabinet 先行拒收，此处不重复报
    // qty>1 同位拒收（spec §2.1）：x/y/z 三串都不含 [PI]/[PN] → 全部实体落到同一中心，不得静默叠放
    if (pd.qty > 1 && ![center.x, center.y, center.z].some(s => s.includes('[PI]') || s.includes('[PN]'))) {
      issues.push({ panelId: p.panelId, field: `panels.${i}.pose.center`,
        message: 'qty>1 的显式位姿必须引用 [PI] 或 [PN] 给各实体分位，否则全部实体落到同一中心' });
      continue;
    }
    for (let n = 1; n <= pd.qty; n++) {
      try { evalPanelCenter(pd, p, n, pd.qty, scope); }
      catch (e) {
        if (e instanceof EvalError) issues.push(...e.issues);
        else throw e;
      }
    }
  }
  if (issues.length) throw new EvalError(issues);
}
