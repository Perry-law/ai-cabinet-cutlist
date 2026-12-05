/** Read-only candidate exploration. Never changes a project or claims factory/production approval. */
import type { ProjectState } from '../core/store';
import { evalCtxOf } from '../core/store';
import type { CabinetModule } from '../core/module';
import { moduleHash } from '../core/module';
import type { RulesContext } from '../core/rules';
import { assertModuleCurrent } from '../core/guard';
import { buildBoardMaterials, connectionScopeOf, validateConnectionContact } from '../core/connections';
import { buildHoleManifest } from './holes';
import { appendPilotFaceHoles, type PilotFaceHole } from './pilot-operations';
import { ExportError, type ExportIssue } from './exporter';

export interface CamSpacingCandidate {
  inset: number;
  status: 'geometry-clear' | 'incomplete' | 'rejected';
  stations: { connectionId: string; segment: number; values: number[] }[];
  holeCount: number;
  scope: 'generated-holes-only' | 'declared-face-holes-checked';
  unresolved: string[];
  warnings: string[];
  issues: ExportIssue[];
}
export interface CamSpacingPreview {
  cabinetId: string;
  sourceModuleHash: string;
  productionApproved: false;
  notChecked: readonly string[];
  results: CamSpacingCandidate[];
}
export function previewCamSpacing(state: ProjectState, modules: ReadonlyMap<string, CabinetModule>, context: RulesContext,
  input: { cabinetId: string; insets: number[]; explicitFaceHoles?: PilotFaceHole[] }): CamSpacingPreview {
  const cabinet = state.cabinets[input.cabinetId];
  if (!cabinet || !state.order.includes(input.cabinetId)) throw Error('找不到柜体');
  if (cabinet.structure) throw Error('动态结构尚未支持本候选预览');
  const source = modules.get(cabinet.moduleId);
  if (!source || !source.connections?.length) throw Error('柜体缺少已声明的连接');
  assertModuleCurrent(cabinet, source);
  if (!Array.isArray(input.insets) || !input.insets.length || input.insets.length > 100 ||
    input.insets.some(x => !Number.isFinite(x) || x <= 0) || new Set(input.insets).size !== input.insets.length)
    throw Error('端距候选必须是唯一的正有限数字，且数量为1至100');
  // Work only on a copy of the requested cabinet; never alter identities, state or its frozen module.
  const one = structuredClone(state); one.order = [input.cabinetId]; one.cabinets = { [input.cabinetId]: structuredClone(cabinet) };
  const sourceMap = new Map([[source.id, source]]);
  buildHoleManifest(one, sourceMap, context, { revision: 0, allowPartial: true });
  const options = { params: cabinet.params, instance: cabinet.instance };
  const boards = buildBoardMaterials(source, input.cabinetId, evalCtxOf(one), options);
  const scope = connectionScopeOf(source, input.cabinetId, evalCtxOf(one), boards, cabinet.params);
  for (const connection of source.connections) {
    const found = validateConnectionContact(connection, boards, scope, input.cabinetId).stations;
    for (let i = 0; i < connection.contact.segments.length; i++)
      if (found.filter(s => s.segmentIndex === i).length !== 2) throw Error('仅支持每个接缝区段原有两个站位的候选预览');
  }
  const results = input.insets.map(inset => {
    const mod = structuredClone(source);
    for (const c of mod.connections!) c.stations = { mode: 'equal', count: 2, e0: inset, e1: inset };
    const candidate = structuredClone(one); candidate.cabinets[input.cabinetId]!.moduleHash = moduleHash(mod);
    const result: CamSpacingCandidate = { inset, status: 'rejected', stations: [], holeCount: 0,
      scope: 'generated-holes-only', unresolved: [], warnings: [], issues: [] };
    try {
      const manifest = buildHoleManifest(candidate, new Map([[mod.id,mod]]), context, { revision: 0, allowPartial: true });
      const c = manifest.cabinets[0]!;
      result.unresolved = c.unsupported.map(u => 'kind' in u ? u.kind : u.reason);
      if (input.explicitFaceHoles !== undefined) {
        if (!c.unsupported.length || !input.explicitFaceHoles.length || input.explicitFaceHoles.some(op => !op.requirementId))
          throw Error('显式孔必须绑定当前尚未解决的加工需求');
        const checked = appendPilotFaceHoles(manifest, boards, input.explicitFaceHoles);
        result.holeCount = checked.cabinets[0]!.holes.length;
        result.scope = 'declared-face-holes-checked'; result.unresolved = [];
        result.warnings = checked.cabinets[0]!.warnings;
      } else { result.holeCount = c.holes.length; result.warnings = c.warnings; }
      result.stations = mod.connections!.flatMap(connection => connection.contact.segments.map((segment, i) => ({
        connectionId: connection.connectionId, segment: i, values: [segment.from + inset, segment.to - inset],
      })));
      result.status = result.unresolved.length ? 'incomplete' : 'geometry-clear';
    } catch (error) {
      result.issues = error instanceof ExportError && error.errors.length ? error.errors :
        [{ code: 'PREVIEW_INVALID', message: error instanceof Error ? error.message : String(error) }];
    }
    return result;
  });
  return { cabinetId:input.cabinetId, sourceModuleHash:moduleHash(source), productionApproved:false,
    notChecked:['factory-spacing-standard','manufacturing-face','hardware-clearance','assembly-sequence','groove-collision','machine-and-physical-test'], results };
}
