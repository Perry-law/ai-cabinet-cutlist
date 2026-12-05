import { resolveProjectModules, validateStructureCabinet } from './structure';
import type { StructureStack } from './structure-schema';
import { assertRulesLibCurrent, RulesLibMismatchError, type RulesContext, type RulesLibState } from './rules';
import { buildBoardMaterials, type HoleRecord } from './connections';
import type { EvaluatedOutline } from './outline';
import type { Vec3 } from './pose';
import { nativeToCanonical } from './board-frame';
import { buildHoleManifest, type UnsupportedMachining } from '../adapter/holes';
import { ExportError, type ExportIssue } from '../adapter/exporter';
import { evaluateCabinet, EvalError, type Panel } from './cabinet';
import { layoutCabinet, type EntityPlacement } from './layout';
import type { CabinetModule, NativeTransform, PanelPose } from './module';
import { assertModuleCurrent, ModuleMismatchError } from './guard';
import { applyInstanceToPlacement } from './pose';
import { evalCtxOf, panelEdgebandOf, ZERO_POSE, type CabinetPose, type NestSettings, type PanelEdgeband, type PanelLabelMark, type ProjectState } from './store';

export interface PanelView {
  panelId: string; name: string; qty: number;
  length: number; width: number; thickness: number;
  material: string; grain: 'length' | 'width' | 'free';
  edges: { F: number; B: number; L: number; R: number };
  /** 完整稳定目标键，含 cabinetId；不能由 UI 用字符串斜杠规则反推。 */
  panelKey: string;
  /** 服务端同源投影：effective 必须与 buildCutlist 一致。 */
  settings: {
    edgeband: { template: PanelEdgeband; effective: PanelEdgeband; source: 'template' | 'override' };
    machiningFace: { value: 'A' | 'B' | undefined; source: 'panel' | 'project' | 'unset' };
    visibleFace: { value: 'A' | 'B' | 'both' | undefined; source: 'panel' | 'unset' };
  };
  labelMark?: PanelLabelMark;
  irregularBoardIds?: string[];
  explicitPose: PanelPose | null;
}
export interface CabinetHoleInfo {
  state: 'ok' | 'partial' | 'invalid' | 'disabled'; revision: number; rulesLib: string | null;
  holes: HoleRecord[]; errors: ExportIssue[]; warnings: string[]; unsupported: UnsupportedMachining[];
}
export interface HoleView extends HoleRecord {
  /** 原生BAN起终点经同一板件装配变换投影到3D世界坐标；UI不得自行推导。 */
  worldStart: Vec3; worldEnd: Vec3;
}
export interface Board2DView {
  boardId: string; name: string; material: string; L: number; W: number; T: number;
  /** 原生 BAN → canonical 的逐板变换；缺省=原生即 canonical（M4-A 3D 真形要用它换算轮廓） */
  nativeTransform?: NativeTransform;
  faceEvidence: 'verified' | 'unverified';
  faceWorldNormals: { A: Vec3; B: Vec3 };
  faceSemantics: { assemblyOutsideFace: 'A' | 'B' | null; textureFrontFace: 'A' | 'B' | null; machineFirstFace: 'A' | 'B' | null };
  outline: EvaluatedOutline; holes: HoleView[]; edgebandBySegment: Record<string, number | null>;
  grainDirection: [number, number] | null;
}
export interface CabinetView {
  structure?: StructureStack;
  id: string; moduleId: string; moduleVersion: number; moduleHash: string;
  params: Record<string, number>;
  instance: CabinetPose;        // 柜体实例位姿（spec §2.3；v2/v3 迁移补零，恒存在）
  panels: PanelView[];          // panelId/name/qty/尺寸/material/grain/edges/explicitPose
  entities: EntityPlacement[];  // center/size3d/faceAxes 均为实例变换后世界值（T5）
  locatedCount: number; totalCount: number;
  holeInfo?: CabinetHoleInfo | null; boards2D?: Board2DView[]; outlineSimplified3D?: boolean;
  evalError?: { message: string; issues?: unknown[]; code?: string };  // 单柜求值失败不拖垮整视图
}
export interface ViewResult {
  ok: true;
  revision: number;
  canUndo: boolean; canRedo: boolean;
  globals: Record<string, number>; edgebandThick: number; edgebandFollow: 0 | 1;
  nestSettings: NestSettings;
  rulesLib: RulesLibState | null;
  /** 整单默认加工面（未定则 undefined）。UI 要能核对，不能只存在项目文件里。 */
  defaultMachiningFace?: 'A' | 'B';
  /** 逐板加工面/见光面标记，键 = `柜体id/板件id`。 */
  panelFaces?: Record<string, { machiningFace?: 'A' | 'B'; visibleFace?: 'A' | 'B' | 'both' }>;
  cabinets: CabinetView[];
}

function panelViewOf(p: Panel, mod: CabinetModule, cabinetId: string, state: ProjectState): PanelView {
  const bareId = p.panelId.slice(cabinetId.length + 1);
  const def = mod.panels.find(d => d.id === bareId);
  const panelMark = state.panelFaces?.[p.panelId];
  const machiningFace = panelMark?.machiningFace ?? state.defaultMachiningFace;
  const visibleFace = panelMark?.visibleFace;
  const override = state.panelEdgebands?.[p.panelId];
  const labelMark = state.panelLabelMarks?.[p.panelId];
  return {
    panelId: bareId, name: p.name, qty: p.qty,
    length: p.length, width: p.width, thickness: p.thickness,
    material: p.material, grain: p.grain,
    edges: { ...p.edgeband },
    panelKey: p.panelId,
    ...(labelMark ? { labelMark: { ...labelMark } } : {}),
    ...(p.irregularBoardIds ? { irregularBoardIds: [...p.irregularBoardIds] } : {}),
    settings: {
      edgeband: { template: { ...p.edgeband }, effective: { ...panelEdgebandOf(p, state) },
        source: override === undefined ? 'template' : 'override' },
      machiningFace: { value: machiningFace, source: panelMark?.machiningFace !== undefined ? 'panel'
        : state.defaultMachiningFace !== undefined ? 'project' : 'unset' },
      visibleFace: { value: visibleFace, source: visibleFace === undefined ? 'unset' : 'panel' },
    },
    // 同上：模块定义的 pose 不能外泄引用，否则一次视图写入会制造假的 MODULE_MISMATCH。
    explicitPose: def?.pose ? structuredClone(def.pose) : null,
  };
}

function cabinetHoleInfo(state: ProjectState, modules: ReadonlyMap<string, CabinetModule>, id: string,
  context: RulesContext | undefined, revision: number): CabinetHoleInfo | null {
  const instance = state.cabinets[id]!, mod = modules.get(instance.moduleId)!;
  if (!mod.connections?.length && !mod.machiningRequirements?.length) return null;
  const base = { revision, rulesLib: state.rulesLib?.fingerprint ?? null, holes: [] as HoleRecord[],
    errors: [] as ExportIssue[], warnings: [] as string[], unsupported: [] as UnsupportedMachining[] };
  if (!state.rulesLib?.enabled.length) return { ...base, state: 'disabled' };
  if (!context) return { ...base, state: 'invalid', errors: [{ code: 'RULES_LIB_MISMATCH', message: '规则库依赖不可读取' }] };
  try {
    // 按柜调用同一导出管线；允许未配置用于屏上说明，不豁免invalid。
    const manifest = buildHoleManifest({ ...state, cabinets: { [id]: instance }, order: [id] }, modules, context,
      { revision, allowPartial: true });
    const cabinet = manifest.cabinets[0]!;
    return { ...base, state: manifest.status === 'partial' ? 'partial' : 'ok', holes: cabinet.holes,
      errors: cabinet.errors, warnings: cabinet.warnings, unsupported: cabinet.unsupported };
  } catch (error) {
    const cabinet = error instanceof ExportError ? error.cabinets.find(c => c.id === id) : undefined;
    return { ...base, state: 'invalid', errors: error instanceof ExportError ? error.errors
      : [{ code: 'HOLE_OUT_OF_CONTOUR', message: error instanceof Error ? error.message : String(error) }],
      warnings: cabinet?.warnings ?? [], unsupported: cabinet?.unsupported ?? [] };
  }
}
function boardViews(state: ProjectState, mod: CabinetModule, id: string, holes: HoleRecord[]): Board2DView[] {
  const instance = state.cabinets[id]!;
  const boards = buildBoardMaterials(mod, id, evalCtxOf(state), { params: instance.params, instance: instance.instance });
  return [...boards.values()].map(board => {
    const bands: Record<string, number | null> = {};
    for (const ring of board.outline.rings) for (const segment of ring.segments) {
      const explicit = board.definition.edgebandBySegment?.[segment.segmentId];
      if (explicit !== undefined) bands[segment.segmentId] = explicit === 0 ? 0
        : state.edgebandThick * (explicit === 'follow' ? state.edgebandFollow : 1);
      else if (board.outline.source === 'default-rect') {
        // 矩形旧F/B/L/R别名按canonical边界定位，native交换/翻转不能只照数组序号抄标签。
        const [a, b] = [segment.from, segment.to].map(p => board.nativeTransform
          ? nativeToCanonical([p[0], p[1], 0], board.nativeTransform) : [p[0], p[1], 0]);
        const near = (x: number, y: number) => Math.abs(x - y) < 1e-7;
        bands[segment.segmentId] = a && b && near(a[1]!, 0) && near(b[1]!, 0) ? board.panel.edgeband.L
          : a && b && near(a[0]!, board.panel.width) && near(b[0]!, board.panel.width) ? board.panel.edgeband.F
          : a && b && near(a[1]!, board.panel.length) && near(b[1]!, board.panel.length) ? board.panel.edgeband.R
          : a && b && near(a[0]!, 0) && near(b[0]!, 0) ? board.panel.edgeband.B : null;
      } else bands[segment.segmentId] = null; // 异形边未声明，不把未知当不封。
    }
    const faces = board.definition.faces;
    const boardHoles: HoleView[] = holes.filter(h => h.boardId === board.boardId).map(h => ({
      ...structuredClone(h), worldStart: board.toWorld(h.start), worldEnd: board.toWorld(h.end),
    }));
    return { boardId: board.boardId, name: board.panel.name, material: board.panel.material,
      L: board.L, W: board.W, T: board.T, faceEvidence: board.faceEvidence,
      faceWorldNormals: { A: board.faceNormal('A'), B: board.faceNormal('B') },
      faceSemantics: { assemblyOutsideFace: faces?.assemblyOutsideFace ?? null,
        textureFrontFace: faces?.textureFrontFace ?? null, machineFirstFace: faces?.machineFirstFace ?? null },
      ...(board.nativeTransform ? { nativeTransform: structuredClone(board.nativeTransform) } : {}),
      outline: structuredClone(board.outline), holes: boardHoles,
      edgebandBySegment: bands, grainDirection: board.grainDirection ? [board.grainDirection[0], board.grainDirection[1]] : null };
  });
}
function simplifiedIn3D(boards: Board2DView[]): boolean {
  return boards.some(board => board.outline.rings.length !== 1 || board.outline.rings[0]!.segments.length !== 4 ||
    board.outline.rings[0]!.segments.some(segment => [segment.from, segment.to].some(([x, y]) =>
      !((Math.abs(x) < 1e-7 || Math.abs(x - board.W) < 1e-7) && (Math.abs(y) < 1e-7 || Math.abs(y - board.L) < 1e-7)))));
}

export function buildView(
  state: ProjectState, modules: ReadonlyMap<string, CabinetModule>,
  hist: { canUndo: boolean; canRedo: boolean }, revision: number, context?: RulesContext,
): ViewResult {
  modules=resolveProjectModules(state,modules);
  const ctx = evalCtxOf(state);
  const cabinets: CabinetView[] = [];
  for (const id of state.order) {
    const inst = state.cabinets[id]!;
    const base = {
      id, moduleId: inst.moduleId, moduleVersion: inst.moduleVersion,
      ...(inst.structure?{structure:structuredClone(inst.structure)}:{}),
      moduleHash: inst.moduleHash, params: { ...inst.params },
      // 视图是只读投影：instance 必须复制。原样引用会让调用方写视图时污染 History.current
      // （不推进 revision，撤销/保存都拿到被改过的值）——review P1-2。
      instance: inst.instance ? { ...inst.instance } : { ...ZERO_POSE },
    };
    const mod = modules.get(inst.moduleId);
    if (!mod) {
      cabinets.push({ ...base, panels: [], entities: [], locatedCount: 0, totalCount: 0, boards2D: [],
        holeInfo: { state: 'invalid', revision, rulesLib: state.rulesLib?.fingerprint ?? null, holes: [], errors: [], warnings: [], unsupported: [] },
        evalError: { message: `未知柜型 ${inst.moduleId}` } });
      continue;
    }
    try {
      // R3（验收 P1）：模板热改（同版本改公式）后磁盘模块指纹与建柜盖戳失配——
      // 禁止像导出入口那样让视图静默用新公式重算旧柜（会出现「视图显示新尺寸、
      // 旧排样仍对应旧 revision、项目仍挂旧指纹」的不一致）。
      assertModuleCurrent(inst, mod);
      validateStructureCabinet(state,id,modules);
      if ((mod.connections?.length || mod.machiningRequirements?.length) && state.rulesLib !== null) {
        assertRulesLibCurrent(state, context);

      }
      const panels = evaluateCabinet(mod, id, inst.params, ctx);
      // 实例变换（spec §2.3）：布局输出的模块局部值 → 世界值，cabinetInstance 回填
      const entities = layoutCabinet(mod, id, inst.params, ctx)
        .map(e => applyInstanceToPlacement(e, base.instance));
      const holeInfo = cabinetHoleInfo(state, modules, id, context, revision);
      const boards2D = boardViews(state, mod, id, holeInfo?.holes ?? []);
      cabinets.push({
        ...base, holeInfo, boards2D, outlineSimplified3D: simplifiedIn3D(boards2D),
        panels: panels.map(p => panelViewOf(p, mod, id, state)),
        entities,
        locatedCount: entities.filter(e => e.located).length,
        totalCount: entities.length,
      });
    } catch (e) {
      cabinets.push({
        ...base,
        panels: [], entities: [], locatedCount: 0, totalCount: 0, boards2D: [],
        holeInfo: { state: 'invalid', revision, rulesLib: state.rulesLib?.fingerprint ?? null, holes: [], errors: [], warnings: [], unsupported: [] },
        evalError: {
          code: e instanceof RulesLibMismatchError ? 'RULES_LIB_MISMATCH' : e instanceof ModuleMismatchError ? 'MODULE_MISMATCH' : 'EVAL',
          message: e instanceof ModuleMismatchError
            ? `模板已变更（指纹失配），已禁止按新公式重算旧柜：${e.message}`
            : e instanceof Error ? e.message : String(e),
          ...(e instanceof EvalError ? { issues: e.issues } : {}),
        },
      });
    }
  }
  return {
    ok: true, revision,
    canUndo: hist.canUndo, canRedo: hist.canRedo,
    globals: { ...state.globals }, edgebandThick: state.edgebandThick, edgebandFollow: state.edgebandFollow,
    nestSettings: structuredClone(state.nestSettings),
  ...(state.defaultMachiningFace !== undefined ? { defaultMachiningFace: state.defaultMachiningFace } : {}),
  ...(state.panelFaces !== undefined ? { panelFaces: structuredClone(state.panelFaces) } : {}),
    rulesLib: structuredClone(state.rulesLib),
    cabinets,
  };
}
