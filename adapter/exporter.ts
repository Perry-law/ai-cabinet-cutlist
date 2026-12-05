import { StructureStackSchema } from '../core/structure-schema';
import { resolveProjectModules, validateStructureCabinet } from '../core/structure';
import { z } from 'zod';
import { assertRulesLibCurrent, type RulesContext } from '../core/rules';
import { evaluateCabinet, type Panel } from '../core/cabinet';
import { assertModuleCurrent, ModuleMismatchError } from '../core/guard';
import type { CabinetModule } from '../core/module';
import type { ProjectState } from '../core/store';
import { cutSize, quantizeMm } from './cutsize';
import { evalCtxOf, DEFAULT_NEST, ZERO_POSE, PanelLabelMarkSchema } from '../core/store';
import type { CabinetHoleExport } from './holes';
export interface ExportIssue { code: string; message: string; cabinetId?: string; connectionId?: string; requirementId?: string; boardId?: string; field?: string; holeIds?: string[]; boardIds?: string[]; connectionIds?: string[]; stationId?: string }
export class ExportError extends Error {
  constructor(message: string, readonly errors: ExportIssue[] = [], readonly cabinets: CabinetHoleExport[] = []) {
    super(message); this.name = 'ExportError';
  }
}

export function buildCutlist(
  state: ProjectState, modules: ReadonlyMap<string, CabinetModule>, context?: RulesContext,
): Panel[] {
  modules=resolveProjectModules(state,modules);
  assertRulesLibCurrent(state, context);
  const out: Panel[] = [];
  for (const id of state.order) {
    const inst = state.cabinets[id]!;
    const mod = modules.get(inst.moduleId);
    if (!mod) throw new ExportError(`未知柜型 ${inst.moduleId}（柜体 ${id}）`);
    try { assertModuleCurrent(inst, mod); }
    catch (e) {
      if (e instanceof ModuleMismatchError) throw new ExportError(e.message);
      throw e;
    }
    validateStructureCabinet(state,id,modules);
    out.push(...evaluateCabinet(mod, id, inst.params, evalCtxOf(state)));
  }
  // 逐板封边覆盖：在这里盖一层，下游（清单 CSV / 开料 CSV / NC 期望尺寸）就都吃到同一份真值。
  // 放在出口盖而不是塞进 buildPanels，是因为 buildPanels 只有 EvalContext、看不到整单状态。
  if (state.panelEdgebands) {
    for (const p of out) {
      const override = state.panelEdgebands[p.panelId];
      if (override) p.edgeband = { ...override };
    }
  }
  return out;
}

const round1 = (v: number): string => String(Math.round(v * 10) / 10);
const csvCell = (s: string): string =>
  /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;

/**
 * 排样输入专用 CSV：尺寸列换成**开料尺寸**（成品 − 封边扣减），其余列与 `toCsv` 完全一致。
 *
 * 为什么不能混用：用户看的 `cutlist.csv` 必须是成品尺寸（用户 2026-10-17 钉死），
 * 而排样要摆的是开料件。两者差一个封边扣减，混用会整批小 2mm。
 * 依据：`docs/edgeband-cut-deduction.md`、ADR-0001。
 */
export function toCsvForNesting(panels: Panel[], bandThick: number): string {
  const header = 'name,length_mm,width_mm,thickness_mm,qty,material,grain,edges,panel_id,cabinet_id';
  // 排样要吃**机器几何**，不能沿用界面的 1 位显示精度：
  // 650.333 四边扣 1 应为 648.333，压成 648.3 会让 NC 带 −0.033mm 误差（GPT 复核 R6）。
  const geo = (v: number): string => String(quantizeMm(v));
  const rows = panels.map(p => {
    const cs = cutSize(p.length, p.width, p.edgeband);
    return [
      csvCell(p.name), geo(cs.L), geo(cs.W), geo(p.thickness),
      String(p.qty), csvCell(p.material), p.grain,
      `${round1(p.edgeband.F)} ${round1(p.edgeband.B)} ${round1(p.edgeband.L)} ${round1(p.edgeband.R)}`,
      csvCell(p.panelId), csvCell(p.cabinetId),
    ].join(',');
  });
  return [header, ...rows].join('\n') + '\n';
}

export function toCsv(panels: Panel[]): string {
  const header = 'name,length_mm,width_mm,thickness_mm,qty,material,grain,edges,panel_id,cabinet_id';
  const rows = panels.map(p => [
    csvCell(p.name), round1(p.length), round1(p.width), round1(p.thickness),
    String(p.qty), csvCell(p.material), p.grain,
    `${round1(p.edgeband.F)} ${round1(p.edgeband.B)} ${round1(p.edgeband.L)} ${round1(p.edgeband.R)}`,
    csvCell(p.panelId), csvCell(p.cabinetId),
  ].join(','));
  return [header, ...rows].join('\n') + '\n';
}

const finiteNum = z.number().finite();
const RotYEnum = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);
const CabinetPoseSchema = z.object({ x: finiteNum, y: finiteNum, z: finiteNum, rotY: RotYEnum });
const nestSettingsLegacy = z.object({
  kerf: finiteNum.positive(),
  margin: finiteNum.nonnegative(),
  sheetL: finiteNum.positive(),
  sheetW: finiteNum.positive(),
  seed: z.number().int(),
});
const edgeTrimSchema = z.object({ F: finiteNum.nonnegative(), B: finiteNum.nonnegative(),
  L: finiteNum.nonnegative(), R: finiteNum.nonnegative() }).strict();
const nestSettingsV5 = z.object({ partGap: finiteNum.positive(), cutterDiameter: finiteNum.positive(),
  stockTrim: finiteNum.nonnegative(), sheetL: finiteNum.positive(), sheetW: finiteNum.positive(),
  seed: z.number().int(), edgeTrim: edgeTrimSchema }).strict();
const projectFields = {
  format: z.literal('dsh-modeler-project'),
  globals: z.record(z.string(), finiteNum),
  edgebandThick: finiteNum.positive(),
  edgebandFollow: z.union([z.literal(0), z.literal(1)]),
  // 加工朝向（v5 起可选；老项目没有这两项 = 未定，导出机床文件时会被 core/machining-face 拦）
  defaultMachiningFace: z.enum(['A', 'B']).optional(),
  panelFaces: z.record(z.string(), z.object({
    machiningFace: z.enum(['A', 'B']).optional(),
    visibleFace: z.enum(['A', 'B', 'both']).optional(),
  }).strict()).optional(),
  // 逐板封边覆盖（v5 起可选）：四边各自的封边带厚 mm。拆单时逐块板标，不是柜型固有属性。
  panelEdgebands: z.record(z.string(), z.object({
    F: finiteNum.nonnegative(), B: finiteNum.nonnegative(),
    L: finiteNum.nonnegative(), R: finiteNum.nonnegative(),
  }).strict()).optional(),
  panelLabelMarks: z.record(z.string(), PanelLabelMarkSchema).optional(),
  cabinets: z.array(z.object({
    id: z.string(), moduleId: z.string(), moduleVersion: z.number().int(),
    moduleHash: z.string().regex(/^[0-9a-f]{12}$/),
    structure: StructureStackSchema.optional(),
    params: z.record(z.string(), finiteNum),
    instance: CabinetPoseSchema.optional(),
  })),
};
const ProjectJsonSchema = z.discriminatedUnion('version', [
  z.object({ ...projectFields, version: z.literal(2), nestSettings: nestSettingsLegacy.optional() }),
  z.object({ ...projectFields, version: z.literal(3), nestSettings: nestSettingsLegacy.optional() }),
  z.object({ ...projectFields, version: z.literal(4), nestSettings: nestSettingsLegacy.optional() }),
  z.object({ ...projectFields, version: z.literal(5), nestSettings: nestSettingsV5,
    rulesLib: z.object({ enabled: z.array(z.string().min(1)).refine(ids => new Set(ids).size === ids.length, '重复 ruleId'),
      fingerprint: z.string().regex(/^[0-9a-f]{12}$/).nullable() }).strict().nullable().optional() }),
  z.object({ ...projectFields, cabinets: z.array(projectFields.cabinets.element.strict()), version: z.literal(6), nestSettings: nestSettingsV5,
    rulesLib: z.object({ enabled: z.array(z.string().min(1)).refine(ids => new Set(ids).size === ids.length, '重复 ruleId'),
      fingerprint: z.string().regex(/^[0-9a-f]{12}$/).nullable() }).strict().nullable().optional() }).strict()
]);

export function toProjectJson(state: ProjectState, context?: RulesContext): string {
  assertRulesLibCurrent(state, context);
  return JSON.stringify({
    format: 'dsh-modeler-project', version: state.order.some(id=>state.cabinets[id]!.structure)?6:5,
    globals: state.globals, edgebandThick: state.edgebandThick, edgebandFollow: state.edgebandFollow,
    cabinets: state.order.map(id => state.cabinets[id]!),
    nestSettings: state.nestSettings,
    ...(state.defaultMachiningFace !== undefined ? { defaultMachiningFace: state.defaultMachiningFace } : {}),
    ...(state.panelFaces !== undefined ? { panelFaces: state.panelFaces } : {}),
    ...(state.panelEdgebands !== undefined ? { panelEdgebands: state.panelEdgebands } : {}),
    ...(state.panelLabelMarks && Object.keys(state.panelLabelMarks).length ? { panelLabelMarks: state.panelLabelMarks } : {}),
    ...(state.rulesLib !== null ? { rulesLib: state.rulesLib } : {}),
  }, null, 2);
}

export function fromProjectJson(
  json: string, modules: ReadonlyMap<string, CabinetModule>, context?: RulesContext,
): ProjectState {
  const pj = ProjectJsonSchema.parse(JSON.parse(json));
  if(pj.version!==6&&pj.cabinets.some(c=>c.structure))throw new Error('动态结构必须使用项目格式v6');
  const state: ProjectState = {
    globals: pj.globals, edgebandThick: pj.edgebandThick, edgebandFollow: pj.edgebandFollow,
    cabinets: {}, order: [],
    rulesLib: (pj.version === 5 || pj.version === 6) ? pj.rulesLib ?? null : null,
    ...(pj.defaultMachiningFace !== undefined ? { defaultMachiningFace: pj.defaultMachiningFace } : {}),
    ...(() => {
      const marks: Record<string, { machiningFace?: 'A' | 'B'; visibleFace?: 'A' | 'B' | 'both' }> = {};
      for (const [k, v] of Object.entries(pj.panelFaces ?? {})) {
        const mark: { machiningFace?: 'A' | 'B'; visibleFace?: 'A' | 'B' | 'both' } = {};
        if (v.machiningFace !== undefined) mark.machiningFace = v.machiningFace;
        if (v.visibleFace !== undefined) mark.visibleFace = v.visibleFace;
        if (mark.machiningFace !== undefined || mark.visibleFace !== undefined) marks[k] = mark;
      }
      return Object.keys(marks).length ? { panelFaces: marks } : {};
    })(),
    ...(pj.panelEdgebands !== undefined && Object.keys(pj.panelEdgebands).length
      ? { panelEdgebands: structuredClone(pj.panelEdgebands) } : {}),
    ...(pj.panelLabelMarks && Object.keys(pj.panelLabelMarks).length ? { panelLabelMarks: pj.panelLabelMarks } : {}),
    nestSettings: (pj.version === 5 || pj.version === 6) ? structuredClone(pj.nestSettings)
      : pj.nestSettings ? { ...structuredClone(DEFAULT_NEST), partGap: pj.nestSettings.kerf,
          stockTrim: pj.nestSettings.margin, sheetL: pj.nestSettings.sheetL, sheetW: pj.nestSettings.sheetW, seed: pj.nestSettings.seed }
        : structuredClone(DEFAULT_NEST),
  };
  assertRulesLibCurrent(state, context);
  for(const c of pj.cabinets){
    if(c.id in state.cabinets)throw new Error(`项目含重复柜体 id：${c.id}`);
    state.cabinets[c.id]={id:c.id,moduleId:c.moduleId,moduleVersion:c.moduleVersion,moduleHash:c.moduleHash,params:c.params,instance:c.instance??{...ZERO_POSE},...(c.structure?{structure:structuredClone(c.structure)}:{})};
  }
  modules=resolveProjectModules(state,modules);
  for (const c of pj.cabinets) {
    if (state.order.includes(c.id)) throw new Error(`项目含重复柜体 id：${c.id}`);
    const mod = modules.get(c.moduleId);
    if (!mod) throw new Error(`项目引用了未知柜型 ${c.moduleId}`);
    try { assertModuleCurrent(c, mod); }
    catch (e) {
      if (e instanceof ModuleMismatchError) throw new Error(e.message);
      throw e;
    }
    state.cabinets[c.id] = { id: c.id, moduleId: c.moduleId, moduleVersion: c.moduleVersion, moduleHash: c.moduleHash, params: c.params, ...(c.structure?{structure:structuredClone(c.structure)}:{}), instance: c.instance ? { ...c.instance } : { ...ZERO_POSE } };
    state.order.push(c.id);
  }
  // R2（验收 P1）：形状/指纹合法 ≠ 语义合法。逐柜跑 evaluateCabinet 求值校验
  // （参数范围/约束/成品尺寸），EvalError/ConstraintError 向上抛、由调用方结构化报错，
  // 旧项目/History/revision/排样快照全保留。只做求值校验、不跑布局——
  // 合法但未定位的示意板（布局 located=false）不得被误拒。
  const ctx = evalCtxOf(state);
  const unmatchedLabelMarks = new Set(Object.keys(state.panelLabelMarks ?? {}));
  for (const c of pj.cabinets) {
    const panels = evaluateCabinet(modules.get(c.moduleId)!, c.id, c.params, ctx);
    for (const panel of panels) unmatchedLabelMarks.delete(panel.panelId);
    validateStructureCabinet(state,c.id,modules);
  }
  if (unmatchedLabelMarks.size) throw new Error(`标签工艺标注指向不存在的源板件：${[...unmatchedLabelMarks].join('、')}`);
  return state;
}
