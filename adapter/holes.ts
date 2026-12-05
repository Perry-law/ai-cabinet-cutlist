import { containsArc } from '../core/outline';
import { resolveProjectModules, validateStructureCabinet } from '../core/structure';
import { EvalError, ConstraintError } from '../core/cabinet';
import { assertModuleCurrent, ModuleMismatchError } from '../core/guard';
import { evalCtxOf, type ProjectState } from '../core/store';
import { MachiningRequirementSchema, type MachiningRequirement, type CabinetModule } from '../core/module';
import { buildBoardMaterials, expandCabinetConnections, type HoleRecord, validateConnectionContact, connectionScopeOf } from '../core/connections';
import { checkCabinetHoles } from '../core/holecheck';
import { assertRulesLibCurrent, resolveRule, RulesLibMismatchError, type RulesContext } from '../core/rules';
import { HoleError } from '../core/hole-errors';
import { ExportError, type ExportIssue } from './exporter';
export type ExportedHole = HoleRecord;
export type UnsupportedMachining =
  | { connectionId: string; reason: string; message?: string }
  | { requirementId: string; boardId: string; kind: string; quantity: number; evidence: { source: string; status: string }; face?:'A'|'B'; explicitFaceHoles?:MachiningRequirement['explicitFaceHoles']; reason: string; message?: string };
export interface CabinetHoleExport {
  id: string; valid: boolean; holes: ExportedHole[];
  unsupported: UnsupportedMachining[];
  warnings: string[]; errors: ExportIssue[];
}
export interface HoleExportManifest {
  status: 'complete' | 'partial'; revision: number;
  moduleDeps: { cabinetId: string; moduleId: string; moduleVersion: number; moduleHash: string; hardwareProfileIds: string[] }[];
  rulesLib: string | null; cabinets: CabinetHoleExport[]; grooveCollision: 'notChecked';
}
const issueOf = (error: unknown, extra: Partial<ExportIssue> = {}): ExportIssue => {
  if (error instanceof EvalError) {
    const first = error.issues[0];
    return { code: 'HOLE_OUT_OF_CONTOUR', message: error.message,
      ...(first?.panelId ? { boardId: first.panelId } : {}), ...(first?.field ? { field: first.field } : {}), ...extra };
  }
  if (error instanceof ConstraintError) return { code: 'CONSTRAINT', message: error.message,
    ...(error.cabinetId ? { cabinetId: error.cabinetId } : {}), ...extra };
  if (error instanceof HoleError) return { code: error.code, message: error.message, ...error.detail, ...extra };
  return { code: error instanceof RulesLibMismatchError ? 'RULES_LIB_MISMATCH'
    : error instanceof ModuleMismatchError ? 'MODULE_MISMATCH' : 'HOLE_OUT_OF_CONTOUR',
  message: error instanceof Error ? error.message : String(error), ...extra };
};
const round3 = (n: number) => {
  const v = Number(n.toFixed(3)); return Object.is(v, -0) ? 0 : v;
};
/** 输出量化只发生在全部 double 几何检查通过之后；不复用切板CSV round1。 */
function exportHole(hole: HoleRecord): ExportedHole {
  if (!hole.nativeFace) throw new HoleError('HOLE_NOT_CONFIGURED', '生成孔缺少明确原生加工面',
    { connectionId: hole.connectionId, boardId: hole.boardId, field: 'nativeFace' });
  const diameter = round3(hole.diameter), depth = round3(hole.depth);
  if (!(diameter > 0 && depth > 0)) throw new HoleError('HOLE_OUT_OF_CONTOUR', '孔径/深度超出3位小数输出精度',
    { connectionId: hole.connectionId, boardId: hole.boardId, field: 'export.precision' });
  return { ...hole, diameter, depth, start: hole.start.map(round3) as HoleRecord['start'],
    end: hole.end.map(round3) as HoleRecord['end'], provenance: { ...hole.provenance } };
}
/** 只读现算，revision由会话边界显式注入。未配置与几何非法分开，invalid永不降为partial。 */
export function buildHoleManifest(state: ProjectState, modules: ReadonlyMap<string, CabinetModule>, context: RulesContext,
  opts: { revision: number; allowPartial?: boolean }): HoleExportManifest {
  modules=resolveProjectModules(state,modules);
  if (!Number.isSafeInteger(opts.revision) || opts.revision < 0) throw new ExportError('孔位导出 revision 必须是非负安全整数');
  try { assertRulesLibCurrent(state, context); }
  catch (error) { throw new ExportError((error as Error).message, [issueOf(error)]); }
  const moduleDeps: HoleExportManifest['moduleDeps'] = [];
  for (const id of state.order) {
    const cabinet = state.cabinets[id]!, mod = modules.get(cabinet.moduleId);
    if (!mod) throw new ExportError(`未知柜型 ${cabinet.moduleId}（柜体 ${id}）`);
    try { assertModuleCurrent(cabinet, mod); validateStructureCabinet(state,id,modules); }
    catch (error) { throw new ExportError((error as Error).message, [issueOf(error, { cabinetId: id })]); }
    if ((mod.connections?.length || mod.machiningRequirements?.length) && !state.rulesLib?.enabled.length)
      throw new ExportError('孔位规则库未启用（先 set_rules_lib enable）', [{ code: 'HOLE_NOT_CONFIGURED', message: '规则库未启用', cabinetId: id, field: 'rulesLib' }]);
    moduleDeps.push({ cabinetId: id, moduleId: mod.id, moduleVersion: mod.version, moduleHash: cabinet.moduleHash,
      hardwareProfileIds: [...new Set([...(mod.connections ?? []).map(c => c.hardwareProfileId),
        ...(mod.machiningRequirements ?? []).flatMap(r => r.profileId ? [r.profileId] : [])])].sort() });
  }
  const cabinets: CabinetHoleExport[] = [];
  for (const id of state.order) {
    const cabinet = state.cabinets[id]!, mod = modules.get(cabinet.moduleId)!;
    const result: CabinetHoleExport = { id, valid: true, holes: [], unsupported: [], errors: [], warnings: [] };
    cabinets.push(result);
    const declaresArc = mod.panels.some(panel => panel.outline?.rings.some(ring => ring.segments.some(segment => segment.type === 'arc')));
    if (!declaresArc && !mod.connections?.length && !mod.machiningRequirements?.length) continue;
    try {
      const options = { params: cabinet.params, instance: cabinet.instance };
      const boards = buildBoardMaterials(mod, id, evalCtxOf(state), options);
      const curvedBoards = [...boards.values()].filter(board => containsArc(board.outline));
      if (curvedBoards.length) {
        result.errors.push(...curvedBoards.map(board => ({ code: 'HOLE_UNSUPPORTED_ARC', cabinetId: id,
          boardId: board.boardId, field: 'outline', message: '圆弧板目前仅用于建模核对，孔体沿弧边的校验尚未启用' })));
        result.valid = false;
        continue;
      }
      const scope = connectionScopeOf(mod, id, evalCtxOf(state), boards, cabinet.params);
      const requirementIds = new Set<string>();
      for (const request of mod.machiningRequirements ?? []) {
        const requirementId = `${id}/${request.requirementId}`;
        const definition = mod.panels.find(p => p.id === request.panelId);
        const boardId = `${id}/${request.panelId}${definition && definition.qty > 1 ? `#${request.instance}` : ''}`;
        const board = boards.get(boardId);
        if (!MachiningRequirementSchema.safeParse(request).success || !request.requirementId || requirementIds.has(request.requirementId) || !definition ||
          !Number.isInteger(request.instance) || request.instance < 1 || request.instance > definition.qty || !board || !board.placement.located ||
          !Number.isSafeInteger(request.quantity) || request.quantity < 1) {
          result.errors.push({ code: 'HOLE_PAIR_NOT_TOUCHING', message: '加工需求缺少唯一ID、合法板件实例、位置或正整数数量',
            cabinetId: id, requirementId, boardId, field: 'machiningRequirements' });
        } else {
          result.unsupported.push({ requirementId, boardId, kind: request.kind, quantity: request.quantity,
            evidence: { ...request.evidence }, ...(request.face?{face:request.face}:{}), ...(request.explicitFaceHoles?{explicitFaceHoles:structuredClone(request.explicitFaceHoles)}:{}), reason: 'HOLE_NOT_CONFIGURED', message: '加工需求尚无对应配置；未生成坐标，不假称孔体几何已验证' });
        }
        requirementIds.add(request.requirementId);
      }
      const selected: NonNullable<CabinetModule['connections']> = [], ruleIdMap = new Map<string, string>();
      for (const connection of mod.connections ?? []) {
        const connectionId = `${id}/${connection.connectionId}`;
        try {
          // 同源T5纯几何校验先于规则/硬件查找，未配置不能遮住错板、错面或悬空间隙。
          const { edge, receiver } = validateConnectionContact(connection, boards, scope, id);
          const rule = resolveRule(connection, state.rulesLib!.enabled, context), profile = rule && context.hardware.get(rule.hardwareProfileId);
          if (!rule || !profile || profile.category !== 'cam' ||
            [edge, receiver].some(board => board.T < profile.applies.thicknessMin || board.T > profile.applies.thicknessMax)) {
            result.unsupported.push({ connectionId, reason: 'HOLE_NOT_CONFIGURED', message: '规则/五金未配置或不适用于参与板厚' });
            continue;
          }
          selected.push(connection); ruleIdMap.set(connection.connectionId, rule.ruleId);
        } catch (error) { result.errors.push(issueOf(error, { cabinetId: id, connectionId })); }
      }
      const expanded = expandCabinetConnections({ ...mod, connections: selected }, id, evalCtxOf(state), context.hardware, { ...options, ruleIdMap });
      // 进入生成器前已区分未配置；此处包括HOLE_NOT_CONFIGURED在内的任何核错误都是invalid。
      result.errors.push(...expanded.errors.map(error => {
        const issue = issueOf(error, { cabinetId: id });
        // 几何核只知道杯/杆/预埋字段；用显式连接归属补回实际板ID，不解析中文消息。
        if (!issue.boardId && issue.connectionId && /^(machining|triplet)\./.test(issue.field ?? '')) {
          const connection = selected.find(c => `${id}/${c.connectionId}` === issue.connectionId);
          if (connection) {
            const selector = issue.field?.includes('receiver') ? connection.receiver : connection.edge;
            const definition = mod.panels.find(p => p.id === selector.panelId);
            issue.boardId = `${id}/${selector.panelId}${definition && definition.qty > 1 ? `#${selector.instance}` : ''}`;
          }
        }
        return issue;
      }));
      const checked = checkCabinetHoles(expanded.holes, boards);
      result.errors.push(...checked.errors.map(error => issueOf(error, { cabinetId: id })));
      result.warnings = [...new Set([...expanded.warnings, ...checked.warnings].map(w => `${w.code}: ${w.message}${w.detail.boardId ? ` (${w.detail.boardId})` : ''}`))];
      if (!result.errors.length) result.holes = expanded.holes.map(exportHole);
    } catch (error) { result.errors.push(issueOf(error, { cabinetId: id })); }
    if (result.errors.length) { result.valid = false; result.holes = []; }
  }
  const errors = cabinets.flatMap(c => c.errors);
  if (errors.length) throw new ExportError(`孔位几何失效：${errors.map(e => `${e.code}: ${e.message}`).join('；')}`, errors, cabinets);
  const partial = cabinets.some(c => c.unsupported.length > 0);
  if (partial && !opts.allowPartial) throw new ExportError('孔位存在未配置连接，正常导出已阻断；显式 allowPartial 才可导出 partial',
    cabinets.flatMap(c => c.unsupported.map(u => ({ code: u.reason, message: u.message ?? u.reason, cabinetId: c.id,
      ...('connectionId' in u ? { connectionId: u.connectionId } : { requirementId: u.requirementId, boardId: u.boardId }) }))), cabinets);
  return { status: partial ? 'partial' : 'complete', revision: opts.revision, moduleDeps,
    rulesLib: state.rulesLib?.fingerprint ?? null, cabinets, grooveCollision: 'notChecked' };
}
const csvCell = (value: string): string => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
const fixed3 = (n: number): string => {
  if (!Number.isFinite(n)) throw new ExportError('孔位CSV包含非有限数');
  return round3(n).toFixed(3);
};
/** 必须与同一次manifest JSON一起交付；零孔CSV只有表头，状态在JSON sidecar中。 */
export function holesToCsv(manifest: HoleExportManifest): string {
  const header = 'hole_id,board_id,connection_id,kind,native_face,reference_face,face_evidence,diameter_mm,depth_mm,start_x,start_y,start_z,end_x,end_y,end_z,revision,rules_lib,status,groove_collision,rule_id,hardware_profile_id';
  const rows = manifest.cabinets.flatMap(c => c.holes.map(h => [h.holeId, h.boardId, h.connectionId, h.kind, h.nativeFace ?? '', h.face, h.faceEvidence,
    fixed3(h.diameter), fixed3(h.depth), ...h.start.map(fixed3), ...h.end.map(fixed3), String(manifest.revision), manifest.rulesLib ?? '',
    manifest.status, manifest.grooveCollision, h.provenance.ruleId, h.provenance.hardwareProfileId].map(csvCell).join(',')));
  return [header, ...rows].join('\n') + '\n';
}
