import { containsArc } from '../core/outline';
import { resolveProjectModules } from '../core/structure';
// B2：BAN 一键导出（库函数；CLI 只做薄封装）。
// 只导 complete 的柜（invalid/partial 直接拒绝），不静默少孔。
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { buildBoardMaterials } from '../core/connections';
import { evalCtxOf, panelEdgebandOf, type ProjectState } from '../core/store';
import { isSingleSidedFinish, machiningFaceOf, MachiningFaceError, type UnresolvedFace } from '../core/machining-face';
import type { CabinetModule } from '../core/module';
import type { HoleExportManifest } from './holes';
import { banFilesFor, type BanBoardSpec, type BanHoleSpec } from './ban-writer';
import { makeBanGrainTemplate, resolveBanGrains, nativeBanSpecHash, type BanGrainMap, type ResolvedBanGrain } from './ban-grain';
import type { BoardGeometry } from '../core/connections';

function projectBoards(state: ProjectState, modules: ReadonlyMap<string,CabinetModule>): BoardGeometry[] {
  modules=resolveProjectModules(state,modules);
  return state.order.flatMap(id => {
    const instance=state.cabinets[id]!, mod=modules.get(instance.moduleId);
    if(!mod) throw new Error(`未知模块 ${instance.moduleId}`);
    return [...buildBoardMaterials(mod,id,evalCtxOf(state),{params:instance.params,instance:instance.instance}).values()];
  });
}

/** Separate review file; generating this template never assigns a guessed native value. */
export function banGrainTemplate(state:ProjectState,modules:ReadonlyMap<string,CabinetModule>):BanGrainMap {
  return makeBanGrainTemplate(projectBoards(state,modules));
}

export function declaredBanGrains(state:ProjectState,modules:ReadonlyMap<string,CabinetModule>,map:unknown):Map<string,ResolvedBanGrain> {
  return resolveBanGrains(map,projectBoards(state,modules));
}

const WORKSHOP_MARK = 'machine-live';

/** 车间层目录禁止写入（站岗令）。返回解析后的绝对路径。 */
export function assertJobOutputDir(dir: string): string {
  if (!dir || !dir.trim()) throw new Error('必须显式指定 --out 目录（job 包内），没有默认值');
  const abs = resolve(dir);
  if (abs.split(sep).some(part => part.includes(WORKSHOP_MARK)) || abs.includes(WORKSHOP_MARK)) {
    throw new Error(`拒绝写入车间目录（路径含「${WORKSHOP_MARK}」）：${abs}`);
  }
  return abs;
}


/**
 * 我们的四边（F/B/L/R，canonical 局部系）→ 原生 BAN 的四边。
 *
 * `nt` 是「原生 → canonical」的基矩阵（见 core/board-frame.ts）。反过来 canonical 的 ±x/±y
 * 落到原生哪个方向，取矩阵转置即列：
 *   canonical +x → native (xAxis[0], yAxis[0], zAxis[0])
 *   canonical +y → native (xAxis[1], yAxis[1], zAxis[1])
 * 纯符号翻转时边是确定的：x 翻 → L/R 互换，y 翻 → F/B 互换。
 *
 * x/y 轴被**置换**时（canonical 的 x 落到原生 y 上），F/B 与 L/R 两组整体换位，
 * 需要已确认的原生边定义，否则返回 unconfirmed。
 */
export type NativeEdgeResult =
  | { kind: 'ok'; edges: [number, number, number, number] }
  | { kind: 'unconfirmed'; reason: string };

export function toNativeEdges(
  edges: [number, number, number, number],
  nt?: { xAxis: readonly number[]; yAxis: readonly number[] },
): NativeEdgeResult {
  if (!nt) return { kind: 'ok', edges: [...edges] as [number, number, number, number] };
  // 四边同值（全1/全0）在**任意**置换下都不变，不必纠结朝向 —— 这种情形可以直接放行。
  if (edges.every(v => v === edges[0])) return { kind: 'ok', edges: [...edges] as [number, number, number, number] };
  if (nt.xAxis[0] === 0 || nt.yAxis[1] === 0) {
    return { kind: 'unconfirmed', reason: '封边四边在原生朝向下的映射未确认（板件 x/y 轴被置换）' };
  }
  let [F, B, L, R] = edges;
  if (nt.xAxis[0] === -1) [L, R] = [R, L];
  if (nt.yAxis[1] === -1) [F, B] = [B, F];
  return { kind: 'ok', edges: [F, B, L, R] };
}

const ringPoints = (ring: { segments: { from: [number, number]; to: [number, number] }[] }): [number, number, number][] =>
  ring.segments.map(s => [s.from[0], s.from[1], 0] as [number, number, number]);

/** 从「已 complete 的」孔位清单生成逐板 BAN 规格（原生坐标，不换算）。 */
/**
 * 一板一 BAN 的规格。
 *
 * `strict`（默认 true）：**任何孔/环被丢弃都抛错**，不许「complete 清单 + 静默少几项」冒充整包完成。
 * 真要放行必须显式 `strict: false`，并把 skipped 原样带出去给调用方展示。
 */
export function banSpecsFromManifest(state: ProjectState, modules: ReadonlyMap<string, CabinetModule>,
  manifest: HoleExportManifest, opts: { strict?: boolean } = {}): { boards: BanBoardSpec[]; skipped: { code: string; reason: string }[] } {
  modules=resolveProjectModules(state,modules);
  const strict = opts.strict ?? true;
  if (manifest.status !== 'complete') throw new Error(`孔位清单状态为 ${manifest.status}，BAN 只接受 complete（先处理未配置/失效项）`);
  // 单面饰面板没定加工面 → 拒绝出机床文件（不是警告）。依据见 docs/adr-0002。
  const unresolved = new Map<string, UnresolvedFace>();
  for (const cabinet of manifest.cabinets) {
    for (const board of buildBoardMaterials(modules.get(state.cabinets[cabinet.id]!.moduleId)!,
      cabinet.id, evalCtxOf(state), { params: state.cabinets[cabinet.id]!.params,
        instance: state.cabinets[cabinet.id]!.instance }).values()) {
      if (!isSingleSidedFinish(board.panel.material)) continue;
      if (machiningFaceOf(board.panel, state) !== undefined) continue;
      unresolved.set(board.panel.panelId, { panelId: board.panel.panelId, name: board.panel.name,
        material: board.panel.material });
    }
  }
  if (unresolved.size) throw new MachiningFaceError([...unresolved.values()]);
  const boards: BanBoardSpec[] = [], skipped: { code: string; reason: string }[] = [];
  for (const cabinet of manifest.cabinets) {
    const instance = state.cabinets[cabinet.id]!;
    const mod = modules.get(instance.moduleId)!;
    const materials = buildBoardMaterials(mod, cabinet.id, evalCtxOf(state),
      { params: instance.params, instance: instance.instance });
    for (const board of materials.values()) {
      if (containsArc(board.outline))
        throw new Error(`BAN_OUTLINE_UNSUPPORTED：${board.boardId} 含圆弧，工作台暂未启用 Radius2 加工出口`);
      const exportHoles = cabinet.holes.filter(h => h.boardId === board.boardId);
      // board.L/W 由 buildBoardMaterials 返回时**已经是原生尺寸**（已过一次 nativeTransform），
      // 这里再转一次会让 XY 交换板抛「nativeTransform 与成品箱体不一致」（GPT 复核 R3）。
      const native = { L: board.L, W: board.W, T: board.T };
      const outer = board.outline.rings.find(r => r.kind === 'outer');
      if (!outer) { skipped.push({ code: board.boardId, reason: '缺外环轮廓' }); continue; }
      // 内环（挖空/内框）目前不写进 BAN：若这块板确实有内环，必须显式拒绝，
      // 否则「complete」会掩盖一整条加工路径的丢失（GPT 复核 R4）。
      if (board.outline.rings.some(r => r.kind === 'inner'))
        skipped.push({ code: board.boardId, reason: '内环（挖空/内框）暂不写入 BAN' });
      const holes: BanHoleSpec[] = [];
      for (const h of exportHoles) {
        if (h.kind !== 'HoleV' && h.kind !== 'HoleH') { skipped.push({ code: board.boardId, reason: `${h.holeId}：孔型 ${h.kind} 暂不写 BAN` }); continue; }
        if (!h.nativeFace) { skipped.push({ code: board.boardId, reason: `${h.holeId}：缺原生加工面` }); continue; }
        holes.push({ kind: h.kind, face: h.nativeFace, diameter: h.diameter, start: h.start, end: h.end, name: h.holeId });
      }
      // 封边以 [F, B, L, R] 顺序保存每条边的实际厚度。
      // 原生边映射未确认时，严格导出拒绝该板。
      const e = panelEdgebandOf(board.panel, state);
      const permuted = toNativeEdges([e.F, e.B, e.L, e.R], board.nativeTransform);
      if (permuted.kind === 'unconfirmed') {
        skipped.push({ code: board.boardId, reason: permuted.reason });
      }
      const edgeband: [number, number, number, number] =
        permuted.kind === 'ok' ? permuted.edges : [e.F, e.B, e.L, e.R];
      boards.push({
        code: board.boardId, name: board.panel.name,
        width: native.W, height: native.L, thickness: native.T,
        material: board.panel.material,
        cabinetName: cabinet.id,
        edgeband,
        outline: ringPoints(outer),
        holes,
      });
    }
  }
  if (strict && skipped.length) {
    const head = skipped.slice(0, 5).map(s => `${s.code}（${s.reason}）`).join('；');
    throw new Error(`BAN 导出不完整：${skipped.length} 项无法写入 —— ${head}` +
      `${skipped.length > 5 ? ' …' : ''}。确认后可用 allowIncomplete 显式放行。`);
  }
  return { boards, skipped };
}

export interface BanDraftResult { dir: string; files: string[]; skipped: { code: string; reason: string }[]; status:'complete'|'partial' }

/** 写盘：`<dir>/ban/<板号>.ban` + `<dir>/ban-index.csv`。 */
export function writeBanDrafts(dir: string, boards: BanBoardSpec[], skipped: { code: string; reason: string }[] = [],
  meta: { time?: string; grainDeclarations?:ReadonlyMap<string,ResolvedBanGrain> } = {}): BanDraftResult {
  const abs = assertJobOutputDir(dir);
  if (!boards.length) throw new Error('没有可导出的板（全部被跳过或项目为空）');
  const declarations=meta.grainDeclarations;
  if(!declarations || declarations.size!==boards.length)
    throw new Error('BAN_GRAIN_UNRESOLVED：写出层要求逐板原生Grain声明，不能只填一个枚举字符串');
  for(const board of boards) {
    const d=declarations.get(board.code);
    if((board.grain!=='DIR_VER' && board.grain!=='DIR_NONE') || !d || d.value!==board.grain ||
      !d.evidence?.trim() || !/^[a-f0-9]{64}$/.test(d.frameHash) || d.specHash!==nativeBanSpecHash(board))
      throw new Error(`BAN_GRAIN_UNRESOLVED：${board.code} 缺已声明的原生Grain，拒绝写空值或猜测映射`);
  }
  const rendered=banFilesFor(boards,meta);
  const target = join(abs, 'ban');
  if(existsSync(target) && readdirSync(target).length)
    throw new Error('BAN目标目录非空，请指定新的job目录，避免混入旧板件');
  mkdirSync(target, { recursive: true });
  const files = rendered.map(({ fileName, xml }) => {
    writeFileSync(join(target, fileName), xml, 'utf8');
    return join('ban', fileName);
  });
  const rows = [['code', 'name', 'cabinet', 'holes', 'skipped'].join(',')];
  for (const b of boards) {
    const reason = skipped.filter(s => s.code === b.code).map(s => s.reason).join(' / ');
    rows.push([b.code, JSON.stringify(b.name), JSON.stringify(b.cabinetName ?? ''), String(b.holes.length), JSON.stringify(reason)].join(','));
  }
  writeFileSync(join(abs, 'ban-index.csv'), rows.join('\n') + '\n', 'utf8');
  const status=skipped.length?'partial':'complete';
  writeFileSync(join(abs,'ban-export.manifest.json'),JSON.stringify({format:1,status,
    scope:'BAN工序序列化；不是整单生产放行', skipped,
    boards:boards.map(b=>({boardId:b.code,grain:b.grain,holes:b.holes.length,
      declaration:declarations.get(b.code)!}))},null,2)+'\n','utf8');
  return { dir: abs, files: [...files, 'ban-index.csv','ban-export.manifest.json'], skipped,status };
}
