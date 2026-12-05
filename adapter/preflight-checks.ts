import { loc, type PreflightCheck, type PreflightCheckResult, type PreflightIssue } from '../core/preflight';
import { type BoardGeometry } from '../core/connections';
import { checkCabinetHoles, type BoardMaterial } from '../core/holecheck';
import { panelEdgebandOf } from '../core/store';
import type { NestSettings, ProjectState } from '../core/store';
import type { Panel } from '../core/cabinet';
import type { RunCtx } from './preflight';
import { cutSize, quantizeMm } from './cutsize';
import type { BanBoardSpec } from './ban-writer';
import { assertNestMatchesProject, expectedFromCutlist, type NestLike } from './nest-contract';

const ALL = ['cutlist', 'nest', 'holes', 'ban', 'nc', 'full'] as const;

// 保留原公开入口，实际展开函数独立于整套preflight和Node写盘依赖。
import { expandedBoardIds } from '../core/panel-instances';
export { expandedBoardIds } from '../core/panel-instances';

/** 物理实例 id → 源 Panel 的明确映射（P1：qty>1 的 #i 实例各自核对，不合并同名板） */
export const instancePanelMap = (panels: readonly Panel[]): Map<string, Panel> => {
  const m = new Map<string, Panel>();
  for (const p of panels) for (const iid of expandedBoardIds([p])) m.set(iid, p);
  return m;
};

const panelsComplete: PreflightCheck = {
  id: 'structure.panels-complete', targets: ALL, needs: ['panels'],
  run: (): PreflightCheckResult => ({ issues: [] }), // buildCutlist 成功即齐全；失败走 blocked + 原码
};

const uniqueBoardId: PreflightCheck = {
  id: 'structure.unique-board-id', targets: ALL, needs: ['panels'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const issues: PreflightIssue[] = [];
    const seen = new Set<string>();
    for (const id of expandedBoardIds(ctx.panels!)) {   // 判重先于任何 Map 构建（Q1）
      if (seen.has(id)) issues.push({ code: 'PREFLIGHT_PANEL_DUPLICATE_ID', severity: 'error',
        message: `qty 展开后板件 ID 重复：${id}`, location: loc('evaluation'), objectId: { boardId: id } });
      seen.add(id);
    }
    return { issues };
  },
};

/** 纯结构 selector 解析（P2）：按模块定义/qty 核 selector 存在性，不构造接触几何、不需要 3D 布局。
 *  接触/孔几何校验留在适用 target（holes/ban/full 经 manifest 的 validateConnectionContact）。
 *  错误码与消息沿用 validateConnectionContact 的既有口径（HOLE_PAIR_NOT_TOUCHING），severity 冻结。 */
const connectionSelectors: PreflightCheck = {
  id: 'structure.connection-selectors', targets: ALL, needs: [],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const issues: PreflightIssue[] = [];
    for (const id of ctx.trustedState.order) {
      const inst = ctx.trustedState.cabinets[id]!;
      const mod = ctx.req.modules.get(inst.moduleId)!;
      if (!mod.connections?.length) continue;
      for (const connection of mod.connections) {
        const connectionId = `${id}/${connection.connectionId}`;
        const fail = (message: string, field: string, boardId?: string): void => {
          issues.push({ code: 'HOLE_PAIR_NOT_TOUCHING', severity: 'error', message,
            location: loc('evaluation'),
            objectId: { cabinetId: id, connectionId, ...(boardId === undefined ? {} : { boardId }) } });
        };
        const select = (selector: { panelId: string; instance: number }, field: string) => {
          const pd = mod.panels.find(p => p.id === selector.panelId);
          if (!pd || !Number.isInteger(selector.instance) || selector.instance < 1 || selector.instance > pd.qty) {
            fail('板件/展开实例不存在', field);
            return undefined;
          }
          return pd;
        };
        const edgePd = select(connection.edge, 'edge.instance');
        const recPd = select(connection.receiver, 'receiver.instance');
        if (edgePd && recPd && connection.edge.panelId === connection.receiver.panelId
          && connection.edge.instance === connection.receiver.instance) {
          const qty = edgePd.qty;
          fail('连接不能把同一实体配对到自身', 'receiver',
            `${id}/${connection.edge.panelId}${qty > 1 ? `#${connection.edge.instance}` : ''}`);
        }
        if (edgePd && !connection.edge.surfaceId.startsWith(`${connection.edge.panelId}.`))
          fail('surfaceId 不属于选中的板件', 'edge.surfaceId',
            `${id}/${connection.edge.panelId}${edgePd.qty > 1 ? `#${connection.edge.instance}` : ''}`);
      }
    }
    return { issues };
  },
};

/** 配对/歧义透传：manifest 的结构化 errors 原码透传；已拼好的中文 warning 字符串不反解析（spec §2.3） */
const connectionsPaired: PreflightCheck = {
  id: 'structure.connections-paired', targets: ['holes', 'ban', 'full'], needs: ['manifest'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const issues: PreflightIssue[] = [];
    for (const cab of ctx.manifest!.cabinets)
      for (const e of cab.errors)
        issues.push({ code: e.code, severity: 'error', message: e.message,
          location: loc('evaluation'),
          objectId: { cabinetId: cab.id, ...(e.boardId ? { boardId: e.boardId } : {}),
            ...(e.connectionId ? { connectionId: e.connectionId } : {}) } });
    return { issues };
  },
};

type PanelLike = Pick<Panel, 'panelId' | 'cabinetId' | 'qty' | 'length' | 'width' | 'thickness' | 'edgeband' | 'grain'>;

/** Q3：封边值域 = 非负有限数（0.3/0.5 毫米小数合法），绝不做 ∈{0,1} 旗标判断 */
export function checkFiniteDims(panels: readonly PanelLike[], state: ProjectState): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  for (const p of panels) {
    const eb = panelEdgebandOf(p, state);
    for (const [field, v] of [['length', p.length], ['width', p.width], ['thickness', p.thickness]] as const)
      if (!Number.isFinite(v) || v <= 0)
        issues.push({ code: 'PREFLIGHT_NONFINITE', severity: 'error',
          message: `${p.panelId} 的 ${field} 必须为正有限数`,
          location: loc('evaluation', ['panels', p.panelId, field]),
          objectId: { cabinetId: p.cabinetId, boardId: p.panelId },
          expected: '正有限数', actual: v });
    for (const [k, v] of Object.entries(eb) as [keyof typeof eb, number][])
      if (!Number.isFinite(v) || v < 0)   // 非负有限：0.3/0.5 合法（Q3）
        issues.push({ code: 'PREFLIGHT_EDGEBAND_VALUE', severity: 'error',
          message: `${p.panelId} 封边 ${k} 必须为非负有限数（毫米）`,
          location: state.panelEdgebands?.[p.panelId]
            ? loc('project', ['panelEdgebands', p.panelId, k])
            : loc('module'),
          objectId: { cabinetId: p.cabinetId, boardId: p.panelId },
          expected: '非负有限数', actual: v });
  }
  return issues;
}

export function checkCutSizePositive(panels: readonly PanelLike[], state: ProjectState): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  for (const p of panels) {
    try { cutSize(p.length, p.width, panelEdgebandOf(p, state)); }
    catch (e) { issues.push({ code: 'PREFLIGHT_CUT_SIZE', severity: 'error', message: (e as Error).message,
      location: loc('evaluation', ['panels', p.panelId, 'edgeband']),
      objectId: { cabinetId: p.cabinetId, boardId: p.panelId } }); }
  }
  return issues;
}

export function checkNestFit(panels: readonly PanelLike[], state: ProjectState,
  ns: NestSettings = state.nestSettings): PreflightIssue[] {
  const usableL = ns.sheetL - 2 * ns.stockTrim, usableW = ns.sheetW - 2 * ns.stockTrim;
  const fits = (l: number, w: number) => l <= usableL && w <= usableW;
  const issues: PreflightIssue[] = [];
  for (const p of panels) {
    let cs: { L: number; W: number };
    try { cs = cutSize(p.length, p.width, panelEdgebandOf(p, state)); }
    catch { continue; } // 开料非正由 craft.cut-size-positive 报，不重复
    // Q3：与 assertNestMatchesProject（nc-export.ts）同语义——length 原向、width 旋转、free 皆可
    const ok = p.grain === 'length' ? fits(cs.L, cs.W)
      : p.grain === 'width' ? fits(cs.W, cs.L)
      : fits(cs.L, cs.W) || fits(cs.W, cs.L);
    if (!ok)
      issues.push({ code: 'PREFLIGHT_EXCEED_SHEET', severity: 'error',
        message: `${p.panelId} 开料 ${cs.L}×${cs.W}（grain=${p.grain}）超出有效板幅 ${usableL}×${usableW}（含留边）`,
        location: loc('evaluation', ['panels', p.panelId]),
        objectId: { cabinetId: p.cabinetId, boardId: p.panelId },
        expected: `≤${usableL}×${usableW}`, actual: `${cs.L}×${cs.W}` });
  }
  return issues;
}

const finiteDims: PreflightCheck = {
  id: 'craft.finite-dims', targets: ALL, needs: ['panels'],
  run: c => ({ issues: checkFiniteDims((c as RunCtx).panels!, (c as RunCtx).trustedState) }),
};

const cutSizePositive: PreflightCheck = {
  id: 'craft.cut-size-positive', targets: ALL, needs: ['panels'],
  run: c => ({ issues: checkCutSizePositive((c as RunCtx).panels!, (c as RunCtx).trustedState) }),
};

/** PF4：nc/full 消费候选排样时的可消费参数验证与合并。
 *  合并口径（优先级）：候选已验证值 > effectiveNestSettings > 项目存档 base。
 *  - 板幅/留边/刀径为消费必需：缺失或非法 → undefined（明确拒绝，不静默回退）；
 *  - partGap/seed 若候选提供了就必须合法（出现在统一 nestSettings 里声称是候选有效值的字段
 *    都要先验证）；候选未提供则保留 base（快照里它们是项目默认，不声称来自候选）；
 *  - 只 spread 验证过的值，绝不把非法值带进快照。 */
export const consumableNestSettings = (nest: NestLike | undefined, base: NestSettings): NestSettings | undefined => {
  if (!nest) return undefined;
  const sheet = nest.sheet, params = nest.params;
  if (!sheet || !Number.isFinite(sheet.L) || !Number.isFinite(sheet.W) || sheet.L <= 0 || sheet.W <= 0)
    return undefined;
  const trim = params?.stockTrim;
  if (trim === undefined || !Number.isFinite(trim) || trim < 0) return undefined;
  const tool = params?.cutterDiameter;
  if (tool === undefined || !Number.isFinite(tool) || tool <= 0) return undefined;
  const gap = params?.partGap;
  if (gap !== undefined && (!Number.isFinite(gap) || gap <= 0)) return undefined;
  const seed = params?.seed;
  if (seed !== undefined && (!Number.isFinite(seed) || !Number.isInteger(seed))) return undefined;
  return { ...base, sheetL: sheet.L, sheetW: sheet.W, stockTrim: trim, cutterDiameter: tool,
    ...(gap !== undefined ? { partGap: gap } : {}),
    ...(seed !== undefined ? { seed } : {}) };
};

/** 候选排样可消费参数的明确拒绝口径（与 assertNestMatchesProject 的拒绝风格一致） */
const nestConsumableIssue = (nest: NestLike): PreflightIssue | undefined => {
  const reject = (message: string, expected: string, actual: unknown): PreflightIssue =>
    ({ code: 'PREFLIGHT_NEST_MISMATCH', severity: 'error', message,
      location: loc('artifact', ['nest']), expected, actual: actual ?? '无' });
  const sheet = nest.sheet;
  if (!sheet || !Number.isFinite(sheet.L) || !Number.isFinite(sheet.W) || sheet.L <= 0 || sheet.W <= 0)
    return reject('排样结果缺合法板幅（sheet.L / sheet.W 必须为正有限数）：无法核对件是否装进板幅，拒绝消费该排样',
      '正有限数', sheet ? `${sheet.L}×${sheet.W}` : undefined);
  const trim = nest.params?.stockTrim;
  if (trim === undefined || !Number.isFinite(trim) || trim < 0)
    return reject(`排样结果缺合法留边（params.stockTrim 必须为非负有限数，收到 ${trim ?? '无'}）：` +
      '不得静默回退存档留边，拒绝消费该排样', '非负有限数', trim);
  const tool = nest.params?.cutterDiameter;
  if (tool === undefined || !Number.isFinite(tool) || tool <= 0)
    return reject(`排样结果缺合法刀径（params.cutterDiameter 必须为正有限数，收到 ${tool ?? '无'}）：` +
      'CLI 按候选刀径写 NC，不得静默回退存档刀径，拒绝消费该排样', '正有限数', tool);
  const gap = nest.params?.partGap;
  if (gap !== undefined && (!Number.isFinite(gap) || gap <= 0))
    return reject(`排样结果的 params.partGap 非法（必须为正有限数，收到 ${gap}）：拒绝消费该排样`,
      '正有限数', gap);
  const seed = nest.params?.seed;
  if (seed !== undefined && (!Number.isFinite(seed) || !Number.isInteger(seed)))
    return reject(`排样结果的 params.seed 非法（必须为整数，收到 ${seed}）：拒绝消费该排样`, '整数', seed);
  return undefined;
};

const nestFit: PreflightCheck = {
  id: 'craft.nest-fit', targets: ['nest', 'nc', 'full'], needs: ['panels'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    // 终审 I-2 + GPT P3/PF4：CLI nc/full 手里有 nest 候选时，实际交付参数（板幅/留边/刀径/
    // 间距/种子）以候选的已验证生效值为准（快照在 runPreflight 已合并同一来源）；
    // 不再板幅用候选、留边/刀径用存档——快照与实际 NC 生成参数必须一致。
    if (ctx.req.target === 'nc' || ctx.req.target === 'full') {
      const nest = ctx.candidates.nest as NestLike | undefined;
      if (nest) {
        const bad = nestConsumableIssue(nest);
        if (bad) return { issues: [bad] };
      }
    }
    return { issues: checkNestFit(ctx.panels!, ctx.trustedState, ctx.snapshot.nestSettings) };
  },
};

/** BoardGeometry → checkCabinetHoles 的 BoardMaterial 输入：显式挑字段（改名不改语义），不动 holecheck 输入合同 */
const adaptBoardMaterial = (b: BoardGeometry): BoardMaterial =>
  ({ boardId: b.boardId, L: b.L, W: b.W, T: b.T, outline: b.outline });

/** 孔几何聚合：跨柜 flatten 后重跑 holecheck；severity 冻结——errors/warnings 原级透传，不升级不降级 */
const holeGeometry: PreflightCheck = {
  id: 'craft.hole-geometry', targets: ['holes', 'ban', 'full'], needs: ['manifest', 'boards'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const holes = ctx.manifest!.cabinets.flatMap(c => c.holes);
    const flat = new Map<string, BoardGeometry>();
    for (const [, per] of ctx.boards!) for (const [k, v] of per) flat.set(k, v);
    const r = checkCabinetHoles(holes, new Map([...flat].map(([k, v]) => [k, adaptBoardMaterial(v)])));
    return { issues: [
      ...r.errors.map(e => ({ code: e.code, severity: 'error' as const, message: e.message,
        location: loc('evaluation'),
        objectId: { ...(e.detail.boardId ? { boardId: e.detail.boardId } : {}),
          ...(e.detail.connectionId ? { connectionId: e.detail.connectionId } : {}) } })),
      ...r.warnings.map(w => ({ code: w.code, severity: 'warning' as const, message: w.message,
        location: loc('evaluation'),
        objectId: { ...(w.detail.boardId ? { boardId: w.detail.boardId } : {}) } })),
    ] };
  },
};

export const PREFLIGHT_CHECKS: PreflightCheck[] =
  [panelsComplete, uniqueBoardId, connectionSelectors, connectionsPaired,
    finiteDims, cutSizePositive, nestFit, holeGeometry];

// ---------- 闸② 数据一致性（Task 5，Q5） ----------

/** 最小 RFC4180：引号包围、"" 转义、引号内换行；CRLF 归一。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let cell = '', row: string[] = [], inQ = false;
  const push = () => { row.push(cell); cell = ''; };
  const s = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else inQ = false; }
      else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') push();
    else if (ch === '\n') { push(); rows.push(row); row = []; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { push(); rows.push(row); }
  return rows;
}

type CsvKind = 'cutlist' | 'holes';
const NUM_COLS: Record<CsvKind, Record<string, 'pos' | 'nonneg' | 'posint' | 'finite'>> = {
  cutlist: { length_mm: 'pos', width_mm: 'pos', thickness_mm: 'pos', qty: 'posint' },
  holes: { diameter_mm: 'pos', depth_mm: 'pos', start_x: 'finite', start_y: 'finite',
    start_z: 'finite', end_x: 'finite', end_y: 'finite', end_z: 'finite', revision: 'nonneg' },
};

export function checkCsvFinite(csv: string, kind: CsvKind): PreflightIssue[] {
  const rows = parseCsv(csv);
  if (!rows.length) return [];
  const header = rows[0]!;
  const issues: PreflightIssue[] = [];
  const numCols = NUM_COLS[kind];
  const edgesIdx = kind === 'cutlist' ? header.indexOf('edges') : -1;
  for (let r = 1; r < rows.length; r++) {
    for (let c = 0; c < header.length; c++) {
      const col = header[c]!, raw = rows[r]![c] ?? '';
      if (col in numCols) {
        const n = Number(raw);
        // Number('NaN')=NaN 必须显式拦；空串按缺失拦
        const rule = numCols[col]!;
        const okNum = raw.trim() !== '' && Number.isFinite(n)
          && (rule === 'finite' || n >= 0) && (rule !== 'pos' && rule !== 'posint' || n > 0)
          && (rule !== 'posint' || Number.isInteger(n));
        if (!okNum) issues.push({ code: 'PREFLIGHT_CSV_NONFINITE', severity: 'error',
          message: `CSV 第 ${r + 1} 行 ${col} 列不是合法数值：${raw || '（空）'}`,
          location: loc('artifact', [kind, String(r + 1), col]), expected: rule, actual: raw });
      } else if (c === edgesIdx) {
        const parts = raw.trim().split(/\s+/);
        if (parts.length !== 4 || parts.some(x => !Number.isFinite(Number(x)) || Number(x) < 0))
          issues.push({ code: 'PREFLIGHT_CSV_NONFINITE', severity: 'error',
            message: `CSV 第 ${r + 1} 行 edges 列须为 4 个非负有限数：${raw}`,
            location: loc('artifact', [kind, String(r + 1), 'edges']),
            expected: '4×非负有限数', actual: raw });
      }
      // 文本列一律不扫（Q5：名字可以叫 "Infinity"）
    }
  }
  return issues;
}

/** round1 归一化：CSV 数值列是 1 位显示（exporter.round1 口径），读回按同一口径比较（Q5） */
const round1num = (v: number): number => Math.round(v * 10) / 10;

/** cutlist CSV 读回对照：逐行字段 + qty 实例多重集 vs 项目 panels（round1 归一化） */
export function checkCutlistReadback(csv: string, panels: readonly Panel[], state: ProjectState): PreflightIssue[] {
  const rows = parseCsv(csv);
  if (!rows.length) return [{ code: 'PREFLIGHT_CUTLIST_READBACK', severity: 'error',
    message: 'cutlist CSV 为空，无法读回对照', location: loc('artifact', ['cutlist']),
    expected: '表头+数据行', actual: '（空文件）' }];
  const header = rows[0]!;
  const I = { name: header.indexOf('name'), length: header.indexOf('length_mm'),
    width: header.indexOf('width_mm'), thickness: header.indexOf('thickness_mm'),
    qty: header.indexOf('qty'), material: header.indexOf('material'), grain: header.indexOf('grain'),
    edges: header.indexOf('edges'), pid: header.indexOf('panel_id'), cid: header.indexOf('cabinet_id') };
  const issues: PreflightIssue[] = [];
  const byId = new Map(panels.map(p => [p.panelId, p]));
  const csvQty = new Map<string, number>();
  const fail = (rowNo: number, field: string, pid: string, cabinetId: string | undefined,
    expected: unknown, actual: unknown, msg: string) =>
    issues.push({ code: 'PREFLIGHT_CUTLIST_READBACK', severity: 'error',
      message: `cutlist 读回不符（第 ${rowNo + 1} 行 ${field}）：${msg}`,
      location: loc('artifact', ['cutlist', String(rowNo + 1), field]),
      objectId: { ...(cabinetId ? { cabinetId } : {}), boardId: pid },
      expected, actual });
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]!;
    const pid = row[I.pid] ?? '';
    const panel = byId.get(pid);
    if (!panel) { fail(r, 'panel_id', pid, undefined, [...byId.keys()], pid, `料单多出未知板件 ${pid}`); continue; }
    const eb = panelEdgebandOf(panel, state);
    for (const [i, field, want, label] of [
      [I.name, 'name', panel.name, '板名'], [I.material, 'material', panel.material, '材质'],
      [I.grain, 'grain', panel.grain, '纹向'], [I.cid, 'cabinet_id', panel.cabinetId, '柜号'],
    ] as const)
      if ((row[i] ?? '') !== want)
        fail(r, field, pid, panel.cabinetId, want, row[i] ?? '', `${label}与项目不一致`);
    for (const [i, field, want] of [
      [I.length, 'length_mm', panel.length], [I.width, 'width_mm', panel.width],
      [I.thickness, 'thickness_mm', panel.thickness],
    ] as const)
      if (Number(row[i]) !== round1num(want))
        fail(r, field, pid, panel.cabinetId, round1num(want), row[i] ?? '', '成品尺寸与项目不一致');
    const gotEdges = (row[I.edges] ?? '').trim().split(/\s+/).map(Number);
    const wantEdges = [eb.F, eb.B, eb.L, eb.R].map(round1num);
    if (gotEdges.length !== 4 || gotEdges.some((v, k) => v !== wantEdges[k]!))
      fail(r, 'edges', pid, panel.cabinetId, wantEdges.join(' '), row[I.edges] ?? '（空）', '封边四值与项目不一致');
    const q = Number(row[I.qty]);
    if (!Number.isInteger(q) || q <= 0) fail(r, 'qty', pid, panel.cabinetId, '正整数', row[I.qty] ?? '（空）', '数量非法');
    else csvQty.set(pid, (csvQty.get(pid) ?? 0) + q);
  }
  for (const p of panels) {
    const got = csvQty.get(p.panelId) ?? 0;
    if (got !== p.qty)
      issues.push({ code: 'PREFLIGHT_CUTLIST_READBACK', severity: 'error',
        message: `cutlist 读回不符：${p.panelId} 数量不符（CSV 累计 ${got}，项目 qty=${p.qty}）——缺件或多件`,
        location: loc('artifact', ['cutlist', 'Σ', 'qty']),
        objectId: { cabinetId: p.cabinetId, boardId: p.panelId },
        expected: p.qty, actual: got });
  }
  return issues;
}

type FlatBoardGeom = Pick<BoardGeometry, 'L' | 'W' | 'T' | 'panel'>;

/** 料单↔几何实例：展开多重集对照 + 逐板旋转向量对 {lo,hi}（quantizeMm）+ 厚度 + 材质 */
export function checkCutlistVsBoards(panels: readonly Panel[], flat: Map<string, FlatBoardGeom>): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const q = quantizeMm;
  const count = (xs: readonly string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  const want = count(expandedBoardIds(panels)), have = count([...flat.keys()]);
  for (const [id, n] of want) {
    const m = have.get(id) ?? 0;
    if (m < n) issues.push({ code: 'PREFLIGHT_CUTLIST_VS_BOARDS', severity: 'error',
      message: `几何板缺件：${id}（几何 ${m} 块，料单 ${n} 块）`, location: loc('evaluation'),
      objectId: { boardId: id }, expected: n, actual: m });
  }
  for (const [id, m] of have) {
    const n = want.get(id) ?? 0;
    if (m > n) issues.push({ code: 'PREFLIGHT_CUTLIST_VS_BOARDS', severity: 'error',
      message: `几何板多件：${id}（几何 ${m} 块，料单 ${n} 块）`, location: loc('evaluation'),
      objectId: { boardId: id }, expected: n, actual: m });
  }
  for (const p of panels) {
    // P1：逐物理实例核对（qty>1 时 #i 后缀各自对照），缺实例由多重集段报、这里跳过
    for (const iid of expandedBoardIds([p])) {
      const g = flat.get(iid);
      if (!g) continue;
      const base = { location: loc('evaluation'),
        objectId: { cabinetId: p.cabinetId, boardId: iid } };
      // boards 的 L/W 可能已过 nativeTransform 互换（ban-export.ts:112 注释）——按旋转向量对核
      const loG = q(Math.min(g.L, g.W)), hiG = q(Math.max(g.L, g.W));
      const loP = q(Math.min(p.length, p.width)), hiP = q(Math.max(p.length, p.width));
      if (loG !== loP || hiG !== hiP)
        issues.push({ code: 'PREFLIGHT_CUTLIST_VS_BOARDS', severity: 'error', ...base,
          message: `${iid} 几何尺寸与成品不一致（${loG}×${hiG} vs ${loP}×${hiP}）`,
          expected: `${loP}×${hiP}`, actual: `${loG}×${hiG}` });
      if (q(g.T) !== q(p.thickness))
        issues.push({ code: 'PREFLIGHT_CUTLIST_VS_BOARDS', severity: 'error', ...base,
          message: `${iid} 几何板厚与料单不一致（${q(g.T)} vs ${q(p.thickness)}）`,
          expected: q(p.thickness), actual: q(g.T) });
      if (g.panel.material !== p.material)
        issues.push({ code: 'PREFLIGHT_CUTLIST_VS_BOARDS', severity: 'error', ...base,
          message: `${iid} 几何材质与料单不一致（${g.panel.material} vs ${p.material}）`,
          expected: p.material, actual: g.panel.material });
    }
  }
  return issues;
}

/** BAN 板集核对：多重集（缺件/多件/重复 code）+ 逐板旋转向量对 + 厚度/材质 + 封边四值非负有限（Q3：不是 ∈{0,1}） */
export function checkBanBoards(specs: readonly BanBoardSpec[], panels: readonly Panel[]): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const q = quantizeMm;
  // P1：物理实例 id（qty>1 带 #i 后缀）→ 源 Panel；不删后缀、不合并同名板
  const byId = instancePanelMap(panels);
  const fail = (b: Pick<BanBoardSpec, 'code'>, field: string, expected: unknown, actual: unknown,
    msg: string, severity: 'error' | 'warning' = 'error') =>
    issues.push({ code: 'PREFLIGHT_BAN_BOARDS', severity,
      message: `BAN 板件不符：${b.code} ${msg}`,
      location: loc('artifact', ['ban', b.code, field]),
      objectId: { boardId: b.code }, expected, actual });
  const counts = new Map<string, number>();
  for (const b of specs) counts.set(b.code, (counts.get(b.code) ?? 0) + 1);
  for (const [code, n] of counts)
    if (n > 1) fail({ code }, 'code', '每板一号', `${n} 条`, `板号重复出现 ${n} 次`);
  const covered = new Set(counts.keys());
  for (const [iid, p] of byId)
    if (!covered.has(iid))
      issues.push({ code: 'PREFLIGHT_BAN_BOARDS', severity: 'error',
        message: `BAN 缺件：项目板件实例 ${iid} 没有对应 BAN 板`,
        location: loc('artifact', ['ban', iid]),
        objectId: { cabinetId: p.cabinetId, boardId: iid },
        expected: '存在', actual: '缺失' });
  for (const b of specs) {
    const p = byId.get(b.code);
    if (!p) { fail(b, 'code', [...byId.keys()], b.code, 'BAN 板号在项目中不存在（多件）'); continue; }
    const loB = q(Math.min(b.width, b.height)), hiB = q(Math.max(b.width, b.height));
    const loP = q(Math.min(p.length, p.width)), hiP = q(Math.max(p.length, p.width));
    if (loB !== loP || hiB !== hiP)
      fail(b, 'width/height', `${loP}×${hiP}`, `${b.width}×${b.height}`, '成品尺寸（旋转向量对）不符');
    else if (q(b.width) !== q(p.width) || q(b.height) !== q(p.length))
      fail(b, 'width/height', `width=${q(p.width)} height=${q(p.length)}`,
        `width=${q(b.width)} height=${q(b.height)}`,
        '原向与成品不一致（旋转向量对已过；若非 nativeTransform 互换需复查）', 'warning');
    if (q(b.thickness) !== q(p.thickness))
      fail(b, 'thickness', q(p.thickness), q(b.thickness), '板厚不符');
    if (b.material !== p.material)
      fail(b, 'material', p.material, b.material, '材质不符');
    if (b.edgeband) {
      const eb = b.edgeband;
      if (eb.length !== 4 || eb.some(v => !Number.isFinite(v) || v < 0))
        fail(b, 'edgeband', '4×非负有限数', eb.join(','),
          '封边四值非法（Q3：0.3/0.5 小数合法，不是 ∈{0,1} 旗标）');
    }
  }
  return issues;
}

const csvFinite: PreflightCheck = {
  id: 'consistency.csv-finite', targets: ALL, needs: [],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const issues: PreflightIssue[] = [];
    let any = false;
    if (ctx.candidates.cutlistCsv !== undefined) { any = true;
      issues.push(...checkCsvFinite(ctx.candidates.cutlistCsv, 'cutlist')); }
    if (ctx.candidates.holesCsv !== undefined) { any = true;
      issues.push(...checkCsvFinite(ctx.candidates.holesCsv, 'holes')); }
    if (!any) return { issues: [], status: 'notChecked' };
    return { issues };
  },
};

const cutlistReadback: PreflightCheck = {
  id: 'consistency.cutlist-readback', targets: ['cutlist', 'full'], needs: ['panels'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const csv = ctx.candidates.cutlistCsv;
    if (csv === undefined) return { issues: [], status: 'notChecked' }; // 可选候选政策
    return { issues: checkCutlistReadback(csv, ctx.panels!, ctx.trustedState) };
  },
};

const cutlistVsBoards: PreflightCheck = {
  id: 'consistency.cutlist-vs-boards', targets: ['holes', 'ban', 'full'],
  needs: ['panels', 'boards'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const flat = new Map<string, FlatBoardGeom>();
    for (const per of ctx.boards!.values()) for (const [k, v] of per) flat.set(k, v);
    return { issues: checkCutlistVsBoards(ctx.panels!, flat) };
  },
};

const banBoards: PreflightCheck = {
  id: 'consistency.ban-boards', targets: ['ban', 'full'], needs: ['panels'],
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    const specs = ctx.candidates.banBoards;
    if (specs === undefined) return { issues: [], status: 'notChecked' }; // 可选候选政策
    return { issues: checkBanBoards(specs, ctx.panels!) };
  },
};

/** 边序/面/坐标的深度核对本轮不做，显式列出（恒 notChecked） */
const banGeometryDeep: PreflightCheck = {
  id: 'consistency.ban-geometry-deep', targets: ['ban', 'full'],
  run: (): PreflightCheckResult => ({ issues: [], status: 'notChecked' }),
};

const nestMatches: PreflightCheck = {
  id: 'consistency.nest-matches', targets: ['nc', 'full'], needs: ['panels'],
  requiresCandidates: ['nest'], // nc 必需候选：缺 → 运行器推 PREFLIGHT_CANDIDATE_MISSING + blocked（Q2）
  run: (raw): PreflightCheckResult => {
    const ctx = raw as RunCtx;
    try {
      assertNestMatchesProject(ctx.candidates.nest as NestLike,
        expectedFromCutlist(ctx.panels!, ctx.trustedState.edgebandThick));
    } catch (e) {
      return { issues: [{ code: 'PREFLIGHT_NEST_MISMATCH', severity: 'error',
        message: (e as Error).message, location: loc('artifact', ['nest']) }] };
    }
    return { issues: [] };
  },
};

PREFLIGHT_CHECKS.push(csvFinite, cutlistReadback, cutlistVsBoards,
  banBoards, banGeometryDeep, nestMatches);
