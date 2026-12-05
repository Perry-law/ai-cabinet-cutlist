import { createHash } from 'node:crypto';
import { buildHoleManifest } from './holes';
import { ExplicitOperationsSchema, prepareHoleManifest } from './explicit-operations';
import { ExportError, toProjectJson } from './exporter';
import { buildBoardMaterials } from '../core/connections';
import { reviewCupMouthAccess } from '../core/hole-review';
import { moduleHash, type CabinetModule } from '../core/module';
import { resolveProjectModules } from '../core/structure';
import { evalCtxOf, type ProjectState } from '../core/store';
import { canonicalWorkspaceJson, type WorkspaceContext } from '../core/workspace';
import type { RulesContext } from '../core/rules';
import type { ExportIssue } from './exporter';

export interface HoleReviewIssue {
  code: string; severity: 'error' | 'warning'; basis: 'existing-geometry' | 'cam-integrity' | 'conditional-mouth-access';
  message: string; cabinetId: string; boardIds: string[]; connectionIds: string[]; holeIds: string[]; field?: string; conditional?: string;
}
export interface HoleReviewReport {
  format: 1; status: 'completed' | 'partial' | 'blocked';
  snapshot: { projectHash: string; moduleDeps: { cabinetId: string; moduleHash: string }[]; rulesFingerprint: string | null;
    explicitOperationsHash: string | null; reviewerVersion: 1; context: WorkspaceContext | null };
  scope: 'current-cabinet' | 'project-per-cabinet'; source: 'generated-connections' | 'prepared-with-explicit-operations';
  issues: HoleReviewIssue[];
  checks: { id: 'hole-geometry' | 'cam-integrity' | 'cam-mouth-access'; status: 'checked' | 'partial' | 'notApplicable' | 'notChecked' | 'blocked'; checkedCount: number; skippedCount: number; reason?: string }[];
  notChecked: string[];
}
const issueFrom = (i: ExportIssue, severity: 'error' | 'warning' = 'error'): HoleReviewIssue => ({
  code: i.code, severity, basis: i.code === 'HOLE_CAM_INTEGRITY' ? 'cam-integrity' : i.code === 'HOLE_MOUTH_OCCLUDED' ? 'conditional-mouth-access' : 'existing-geometry',
  message: i.message, cabinetId: i.cabinetId ?? '', boardIds: i.boardIds ?? (i.boardId ? [i.boardId] : []),
  connectionIds: i.connectionIds ?? (i.connectionId ? [i.connectionId] : []), holeIds: i.holeIds ?? [],
  ...(i.field ? { field: i.field } : {}), ...(severity === 'warning' ? { conditional: '仅表示最终位置可能遮挡杯孔口；预锁、工具可达和实际安装顺序未检查。' } : {}),
});

/** Read-only report composed from the existing strict hole manifest and board geometry. */
export function buildHoleReviewReport(input: { state: ProjectState; modules: ReadonlyMap<string, CabinetModule>; context?: RulesContext;
  workspaceContext?: WorkspaceContext | null; cabinetId?: string; revision: number; explicitOperations?: unknown }): HoleReviewReport {
  const { state, context, revision } = input;
  if (input.cabinetId && !state.cabinets[input.cabinetId]) throw new Error(`未知柜体 ${input.cabinetId}`);
  const selectedOrder = input.cabinetId ? [input.cabinetId] : [...state.order];
  const selectedState = { ...structuredClone(state), order: selectedOrder,
    cabinets: Object.fromEntries(selectedOrder.map(id => [id, state.cabinets[id]!])) } as ProjectState;
  const modules = resolveProjectModules(selectedState, input.modules);
  const projectHash = createHash('sha256').update(canonicalWorkspaceJson(JSON.parse(toProjectJson(state, context)))).digest('hex');
  const moduleDeps = selectedOrder.map(id => { const mod = modules.get(selectedState.cabinets[id]!.moduleId); return { cabinetId: id, moduleHash: mod ? moduleHash(mod) : '' }; });
  const base: HoleReviewReport = { format: 1, status: 'completed', snapshot: { projectHash, moduleDeps,
      rulesFingerprint: selectedState.rulesLib?.fingerprint ?? null, explicitOperationsHash: null, reviewerVersion: 1,
      context: input.workspaceContext ?? null }, scope: input.cabinetId ? 'current-cabinet' : 'project-per-cabinet',
    source: input.explicitOperations === undefined ? 'generated-connections' : 'prepared-with-explicit-operations', issues: [], checks: [],
    notChecked: ['完整安装顺序', '预装螺杆占位/插板路径', '螺丝刀等工具可达', '跨柜遮挡', '孔与槽/异形槽碰撞（当前既有孔槽检查为 notChecked）',
      ...(input.explicitOperations === undefined ? ['Web未供应显式铰杯sidecar'] : [])] };
  let manifest: ReturnType<typeof buildHoleManifest> | undefined, buildError: unknown;
  if (!context) buildError = new Error('孔位规则/五金上下文不可用，无法生成可信孔位快照');
  else try {
    manifest = input.explicitOperations === undefined
      ? buildHoleManifest(selectedState, modules, context, { revision, allowPartial: true })
      : prepareHoleManifest(state, input.modules, context, revision, input.explicitOperations);
    if (input.explicitOperations !== undefined) {
      const normalized = ExplicitOperationsSchema.parse(input.explicitOperations);
      base.snapshot.explicitOperationsHash = createHash('sha256').update(canonicalWorkspaceJson(normalized)).digest('hex');
    }
  }
  catch (error) { buildError = error; if (error instanceof ExportError) manifest = { status: 'partial', revision, moduleDeps: [], rulesLib: selectedState.rulesLib?.fingerprint ?? null,
      cabinets: error.cabinets, grooveCollision: 'notChecked' }; }
  if (buildError && !(buildError instanceof ExportError)) base.issues.push(issueFrom({ code: 'HOLE_REVIEW_INPUT_UNAVAILABLE', message: (buildError as Error).message }));
  let holeCount = 0, stationCount = 0, unsupportedCount = 0, cupCount = 0, mouthChecked = 0, mouthSkipped = 0;
  const errorCabs = new Set<string>();
  for (const cabinet of (manifest?.cabinets ?? []).filter(c => selectedOrder.includes(c.id))) {
    unsupportedCount += cabinet.unsupported.length;
    holeCount += cabinet.holes.length;
    stationCount += new Set(cabinet.holes.flatMap(h => h.stationId ? [h.stationId] : [])).size;
    cupCount += cabinet.holes.filter(h => h.role === 'cup' || h.provenance.hardwareProfileId === 'pilot-face-operation').length;
    for (const error of cabinet.errors) { const issue = issueFrom(error); issue.cabinetId = cabinet.id; base.issues.push(issue); errorCabs.add(cabinet.id); }
    if (!cabinet.valid || cabinet.errors.length) continue;
    const inst = selectedState.cabinets[cabinet.id]!, mod = modules.get(inst.moduleId);
    if (!mod) continue;
    const boards = buildBoardMaterials(mod, cabinet.id, evalCtxOf(selectedState), { params: inst.params, instance: inst.instance });
    const mouth = reviewCupMouthAccess(cabinet.holes, boards);
    mouthChecked += mouth.checkedCount; mouthSkipped += mouth.skippedCount;
    base.issues.push(...mouth.warnings.map(w => issueFrom({ code: w.code, message: w.message, cabinetId: cabinet.id,
      ...(w.detail.boardId ? { boardId: w.detail.boardId } : {}), ...(w.detail.boardIds ? { boardIds: w.detail.boardIds } : {}),
      ...(w.detail.connectionId ? { connectionId: w.detail.connectionId } : {}), ...(w.detail.connectionIds ? { connectionIds: w.detail.connectionIds } : {}),
      ...(w.detail.holeIds ? { holeIds: w.detail.holeIds } : {}), ...(w.detail.field ? { field: w.detail.field } : {}) }, 'warning')));
  }
  if (buildError instanceof ExportError && !manifest?.cabinets.length)
    base.issues.push(...buildError.errors.map(error => issueFrom(error)));
  const partial = unsupportedCount > 0 || mouthSkipped > 0 || !manifest || Boolean(buildError && !(buildError instanceof ExportError));
  base.status = errorCabs.size || base.issues.some(i => i.severity === 'error') ? 'blocked' : partial ? 'partial' : 'completed';
  const hasConnections = selectedOrder.some(id => (modules.get(selectedState.cabinets[id]!.moduleId)?.connections?.length ?? 0) > 0);
  base.checks = [
    { id: 'hole-geometry', status: errorCabs.size ? 'blocked' : holeCount ? 'checked' : unsupportedCount ? 'partial' : 'notApplicable', checkedCount: holeCount, skippedCount: 0, ...(errorCabs.size ? { reason: '沿用现有孔几何错误，相关柜体无可用孔集' } : unsupportedCount ? { reason: '未配置需求不生成孔记录，需求数量单独保留' } : {}) },
    { id: 'cam-integrity', status: base.issues.some(i => i.code === 'HOLE_CAM_INTEGRITY') ? 'blocked' : stationCount ? (unsupportedCount ? 'partial' : 'checked') : hasConnections ? 'partial' : 'notApplicable', checkedCount: stationCount, skippedCount: 0, ...(unsupportedCount ? { reason: '未配置连接未进入三孔生成，不计作套组检查' } : {}) },
    { id: 'cam-mouth-access', status: errorCabs.size ? 'blocked' : mouthChecked ? (mouthSkipped ? 'partial' : 'checked') : cupCount === 0 ? 'notApplicable' : 'partial', checkedCount: mouthChecked, skippedCount: mouthSkipped,
      ...(errorCabs.size ? { reason: '孔集无效时不构造遮挡检查输入' } : {}) },
  ];
  return base;
}
