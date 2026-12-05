import { resolveProjectModules } from '../core/structure';
import {
  emptyReport, applicable, jsonSafe, loc, makeSnapshot,
  type PreflightIssue, type PreflightReport, type PreflightRequest,
  type PreflightSnapshot,
} from '../core/preflight';
import { buildCutlist, ExportError, type ExportIssue } from './exporter';
import type { HoleExportManifest } from './holes';
import { prepareHoleManifest } from './explicit-operations';
import { buildBoardMaterials, type BoardGeometry } from '../core/connections';
import { HoleError } from '../core/hole-errors';
import { ConstraintError, EvalError, type Panel } from '../core/cabinet';
import { evalCtxOf, type ProjectState } from '../core/store';
import { assertModuleCurrent, ModuleMismatchError } from '../core/guard';
import { assertRulesLibCurrent, RulesLibMismatchError } from '../core/rules';
import type { BanBoardSpec } from './ban-writer';
import type { NestLike } from './nc-export';
import { PREFLIGHT_CHECKS, consumableNestSettings } from './preflight-checks';

/** candidates 窄化类型（core 侧是 unknown；分层：core 不 import adapter） */
export interface PreflightCandidates {
  cutlistCsv?: string;
  holesCsv?: string;
  banBoards?: BanBoardSpec[];
  nest?: unknown;
}

export interface RunCtx {
  req: PreflightRequest;
  snapshot: PreflightSnapshot;
  trustedState: ProjectState;
  candidates: PreflightCandidates;
  panels?: Panel[];
  manifest?: HoleExportManifest;
  boards?: Map<string, Map<string, BoardGeometry>>; // cabinetId → (boardId → 几何)
}

/** ExportError.errors 原样透传原码；HoleError/EvalError/ConstraintError 按 toCmdError 口径保原码与定位；
 * ModuleMismatch/RulesLibMismatch 保原码；其余兜底 PREFLIGHT_INTERNAL */
export function mapErrorToIssues(e: unknown, cabinetId?: string): PreflightIssue[] {
  const convert = (i: ExportIssue): PreflightIssue => ({
    code: i.code, severity: 'error', message: i.message,
    location: loc('evaluation'),
    objectId: {
      ...(i.cabinetId ?? cabinetId ? { cabinetId: (i.cabinetId ?? cabinetId)! } : {}),
      ...(i.boardId ? { boardId: i.boardId } : {}),
      ...(i.connectionId ? { connectionId: i.connectionId } : {}),
    },
  });
  if (e instanceof ExportError && e.errors.length) return e.errors.map(convert);
  if (e instanceof ModuleMismatchError)
    return [{ code: 'MODULE_MISMATCH', severity: 'error', message: e.message, location: loc('module'),
      ...(cabinetId ? { objectId: { cabinetId } } : {}) }];
  if (e instanceof RulesLibMismatchError)
    return [{ code: 'RULES_LIB_MISMATCH', severity: 'error', message: e.message, location: loc('project') }];
  // 以下三类对照 core/commands.ts toCmdError 同一口径（终审 I-1）：绝不拿 e.name 当 code
  if (e instanceof HoleError)
    return [{ code: e.code, severity: 'error', message: e.message,
      location: loc('evaluation', e.detail.field ? [e.detail.field] : undefined),
      objectId: {
        ...(cabinetId ? { cabinetId } : {}),
        ...(e.detail.boardId ? { boardId: e.detail.boardId } : {}),
        ...(e.detail.connectionId ? { connectionId: e.detail.connectionId } : {}),
      } }];
  if (e instanceof EvalError)
    return e.issues.map(i => ({ code: 'EVAL', severity: 'error' as const,
      message: `${i.panelId} · ${i.field} · ${i.message}`,
      location: loc('evaluation', ['panels', i.panelId, i.field]),
      objectId: { ...(cabinetId ? { cabinetId } : {}), boardId: i.panelId } }));
  if (e instanceof ConstraintError)
    return [{ code: 'CONSTRAINT', severity: 'error', message: e.message, location: loc('module'),
      objectId: { ...(e.cabinetId ?? cabinetId ? { cabinetId: (e.cabinetId ?? cabinetId)! } : {}) },
      ...(e.constraintIndex !== undefined ? { expected: `constraints[${e.constraintIndex}]` } : {}),
      ...(e.paramNames?.length ? { actual: e.paramNames } : {}) }];
  if (e instanceof Error)
    return [{ code: e.name === 'Error' ? 'PREFLIGHT_INTERNAL' : e.name, severity: 'error',
      message: e.message, location: loc('evaluation'),
      ...(cabinetId ? { objectId: { cabinetId } } : {}) }];
  return [{ code: 'PREFLIGHT_INTERNAL', severity: 'error', message: String(e), location: loc('evaluation') }];
}

/** 逐柜可信准备（Q6）：指纹/规则库直接用原类型校验，保原码；失败柜剔除出可信子集 */
function trustedPrep(req: PreflightRequest): { state: ProjectState; issues: PreflightIssue[] } {
  const issues: PreflightIssue[] = [];
  try { assertRulesLibCurrent(req.state, req.context); }
  catch (e) { issues.push(...mapErrorToIssues(e)); }
  const trusted: string[] = [];
  const cabinets: ProjectState['cabinets'] = {};
  for (const id of req.state.order) {
    const inst = req.state.cabinets[id]!;
    const mod = req.modules.get(inst.moduleId);
    if (!mod) {
      issues.push({ code: 'PREFLIGHT_UNKNOWN_MODULE', severity: 'error',
        message: `未知柜型 ${inst.moduleId}（柜体 ${id}）`, location: loc('project', ['cabinets', id]),
        objectId: { cabinetId: id } });
      continue;
    }
    try { assertModuleCurrent(inst, mod); }
    catch (e) { issues.push(...mapErrorToIssues(e, id)); continue; }
    trusted.push(id); cabinets[id] = inst;
  }
  return { state: { ...req.state, order: trusted, cabinets }, issues };
}

export function runPreflight(req: PreflightRequest): PreflightReport {
  req={...req,modules:resolveProjectModules(req.state,req.modules)};
  const candidates = (req.candidates ?? {}) as PreflightCandidates;
  // GPT P3/PF4：nc/full 消费候选排样时，报告快照的 nestSettings 反映实际消费参数（板幅/留边/
  // 刀径/间距/种子取候选已验证生效值，与 craft.nest-fit 同一 consumable 口径；候选已验证值 >
  // override > 项目存档）；参数缺失/非法不合并，由 craft.nest-fit 明确拒绝，不静默回退。
  const base = req.effectiveNestSettings ?? req.state.nestSettings;
  const consumed = (req.target === 'nc' || req.target === 'full')
    ? consumableNestSettings(candidates.nest as NestLike | undefined, base) : undefined;
  const snapshot = makeSnapshot(req.state, req.revision, consumed ?? req.effectiveNestSettings);
  const report = emptyReport(req.target, snapshot);
  const prep = trustedPrep(req);
  const push = (i: PreflightIssue) =>
    (i.severity === 'error' ? report.errors : report.warnings)
      .push({ ...i, expected: jsonSafe(i.expected), actual: jsonSafe(i.actual) });
  prep.issues.forEach(push);
  if (req.target === 'nc' || req.target === 'full') {
    for (const cabinetId of prep.state.order) {
      const mod = req.modules.get(prep.state.cabinets[cabinetId]!.moduleId)!;
      for (const panel of mod.panels) {
        if (!panel.outline?.rings.some(ring => ring.segments.some(segment => segment.type === 'arc'))) continue;
        push({ code: 'NC_OUTLINE_UNSUPPORTED', severity: 'error',
          message: `${cabinetId}/${panel.id} 含圆弧，工作台暂未启用圆弧开料 NC`,
          location: loc('module', ['panels', panel.id, 'outline']), objectId: { cabinetId, ...(panel.qty === 1 ? { boardId: `${cabinetId}/${panel.id}` } : {}) } });
      }
    }
  }
  const ctx: RunCtx = { req, snapshot, trustedState: prep.state, candidates };

  // ensure 失败记忆失败态（修复轮1）：失败资源不缓存结果会重复构建并重复推同一批 issue
  let panelsFailed = false, manifestFailed = false, boardsFailed = false;
  const ensurePanels = (): boolean => {
    if (ctx.panels) return true;
    if (panelsFailed) return false;
    try { ctx.panels = buildCutlist(ctx.trustedState, req.modules, req.context); return true; }
    catch (e) { mapErrorToIssues(e).forEach(push); panelsFailed = true; return false; }
  };
  const ensureManifest = (): boolean => {
    if (ctx.manifest) return true;
    if (manifestFailed) return false;
    if (!req.context) {
      push({ code: 'PREFLIGHT_NO_RULES_CONTEXT', severity: 'error',
        message: '孔位类检查需要规则上下文（context），调用方未提供', location: loc('project') });
      manifestFailed = true;
      return false;
    }
    try {
      ctx.manifest = prepareHoleManifest(ctx.trustedState, req.modules, req.context, req.revision, req.explicitOperations);
      return true;
    } catch (e) { mapErrorToIssues(e).forEach(push); manifestFailed = true; return false; }
  };
  const ensureBoards = (): boolean => {
    if (ctx.boards) return true;
    if (boardsFailed) return false;
    try {
      const all = new Map<string, Map<string, BoardGeometry>>();
      for (const id of ctx.trustedState.order) {
        const inst = ctx.trustedState.cabinets[id]!;
        const mod = req.modules.get(inst.moduleId)!; // 可信准备已保证存在
        all.set(id, buildBoardMaterials(mod, id, evalCtxOf(ctx.trustedState),
          { params: inst.params, instance: inst.instance }));
      }
      ctx.boards = all; return true;
    } catch (e) { mapErrorToIssues(e).forEach(push); boardsFailed = true; return false; }
  };
  const ENSURE = { panels: ensurePanels, manifest: ensureManifest, boards: ensureBoards } as const;

  for (const check of PREFLIGHT_CHECKS) {
    if (!applicable(check, req.target)) { report.checks.push({ id: check.id, status: 'notApplicable' }); continue; }
    const ready = (check.needs ?? []).every(n => ENSURE[n]());
    const missingCand = (check.requiresCandidates ?? [])
      .filter(k => (ctx.candidates as Record<string, unknown>)[k] === undefined);
    if (missingCand.length)
      push({ code: 'PREFLIGHT_CANDIDATE_MISSING', severity: 'error',
        message: `检查 ${check.id} 缺少必需候选：${missingCand.join('、')}`, location: loc('artifact') });
    if (!ready || missingCand.length) { report.checks.push({ id: check.id, status: 'blocked' }); continue; }
    const result = check.run(ctx);
    result.issues.forEach(push);
    report.checks.push({ id: check.id,
      status: result.issues.some(i => i.severity === 'error') ? 'fail' : (result.status ?? 'pass') });
  }
  report.checks.push({ id: 'craft.groove-collision', status: 'notChecked' }); // 恒列（spec §3）

  if (ctx.panels) {
    report.coverage.definitions = ctx.panels.length;
    report.coverage.physicalBoards = ctx.panels.reduce((s, p) => s + p.qty, 0);
  }
  report.coverage.connections = ctx.trustedState.order.reduce((s, id) =>
    s + (req.modules.get(ctx.trustedState.cabinets[id]!.moduleId)?.connections?.length ?? 0), 0);
  report.ok = report.errors.length === 0;
  return report;
}
