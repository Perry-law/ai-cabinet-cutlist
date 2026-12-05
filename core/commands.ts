import { StructureFeatureSchema } from './structure-schema';
import { compileStructure, resolveProjectModules, withStructureFeature, validateStructureCabinet, StructureError } from './structure';
import { z } from 'zod';
import { buildHoleManifest, holesToCsv, type CabinetHoleExport } from '../adapter/holes';
import type { ExportIssue } from '../adapter/exporter';
import { assertRulesLibCurrent, rulesLibFingerprint, resolveRule, RulesLibMismatchError, type RulesContext } from './rules';
import { HoleError } from './hole-errors';
import { evaluateCabinet, EvalError, ConstraintError, type PanelIssue } from './cabinet';
import { assertModuleCurrent, ModuleMismatchError } from './guard';
import { moduleHash } from './module';
import type { CabinetModule } from './module';
import type { ProjectState } from './store';
import { evalCtxOf, ZERO_POSE, PanelLabelMarkSchema } from './store';
import { buildCutlist, toCsv, toProjectJson, ExportError } from '../adapter/exporter';
import { runPreflight } from '../adapter/preflight';
import type { PreflightIssue, PreflightReport } from './preflight';

const RotYSchema = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);
const PoseSchemaCmd = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite(), rotY: RotYSchema });

export const CommandSchema = z.discriminatedUnion('action', [
  z.object({action:z.literal('add_structure_feature'),id:z.string().min(1),expectedRevision:z.number().int().nonnegative(),feature:StructureFeatureSchema}).strict(),
  z.object({action:z.literal('update_structure_feature'),id:z.string().min(1),expectedRevision:z.number().int().nonnegative(),feature:StructureFeatureSchema}).strict(),
  z.object({action:z.literal('remove_structure_feature'),id:z.string().min(1),expectedRevision:z.number().int().nonnegative(),featureId:z.string().min(1)}).strict(),
  z.object({ action: z.literal('create_cabinet'), id: z.string().min(1), module: z.string().min(1),
             params: z.record(z.string(), z.number().finite()).optional(),
             instance: PoseSchemaCmd.optional() }),
  z.object({ action: z.literal('set_instance'), id: z.string().min(1),
             x: z.number().finite(), y: z.number().finite(), z: z.number().finite(), rotY: RotYSchema }),
  z.object({ action: z.literal('set_param'), id: z.string().min(1), key: z.string().min(1), value: z.number().finite() }),
  z.object({ action: z.literal('delete_cabinet'), id: z.string().min(1) }),
  z.object({ action: z.literal('duplicate_cabinet'), id: z.string().min(1), newId: z.string().min(1) }),
  z.object({ action: z.literal('set_nest_settings'),
             partGap: z.number().finite().positive().optional(),
             cutterDiameter: z.number().finite().positive().optional(),
             stockTrim: z.number().finite().nonnegative().optional(),
             edgeTrim: z.object({ F: z.number().finite().nonnegative(), B: z.number().finite().nonnegative(),
               L: z.number().finite().nonnegative(), R: z.number().finite().nonnegative() }).partial().strict().optional(),
             sheetL: z.number().finite().positive().optional(),
             sheetW: z.number().finite().positive().optional(),
             seed: z.number().int().optional() }).strict(),
  z.object({ action: z.literal('set_rules_lib'), op: z.enum(['enable', 'disable', 'accept']),
    ids: z.array(z.string().min(1)) }).strict(),
  // 加工朝向：只记录，不推导（见 core/machining-face.ts / docs/adr-0002）
  z.object({ action: z.literal('set_machining_default'), face: z.enum(['A', 'B']).nullable() }).strict(),
  z.object({ action: z.literal('set_panel_face'), panelId: z.string().min(1),
    machiningFace: z.enum(['A', 'B']).nullable().optional(),
    visibleFace: z.enum(['A', 'B', 'both']).nullable().optional() }).strict(),
  // 逐板封边覆盖：拆单时逐块板标（有些条子就是不封边）。改的是开料尺寸，不只是显示。
  z.object({ action: z.literal('set_panel_edgeband'), panelId: z.string().min(1),
    edges: z.object({ F: z.number().finite().nonnegative(), B: z.number().finite().nonnegative(),
      L: z.number().finite().nonnegative(), R: z.number().finite().nonnegative() }).strict().nullable() }).strict(),
  z.object({ action: z.literal('set_panel_label'), panelId: z.string().min(1),
    mark: PanelLabelMarkSchema.nullable() }).strict(),
  z.object({ action: z.literal('export_cutlist') }),
  z.object({ action: z.literal('export_holes'), allowPartial: z.boolean().optional() }).strict(),
  // 会话级命令（T4）：形状入 Schema 对 UI/AI 统一，但替换整个会话，由 Session.dispatch 特判，不进 apply() 纯函数通道
  z.object({ action: z.literal('import_project'), json: z.string() }),
  z.object({ action: z.literal('new_project') }),
]);
export type Command = z.infer<typeof CommandSchema>;

// 结构化错误定位（GPT 二轮 B3）：字段从异常对象/校验 issues 透传，不解析中文消息。
export interface CommandError {
  code: string;
  errors?: ExportIssue[] | undefined;
  cabinets?: CabinetHoleExport[] | undefined;
  connectionId?: string | undefined;
  requirementId?: string | undefined;
  boardId?: string | undefined;
  message: string;
  cabinetId?: string | undefined;        // 出错的柜体
  field?: string | undefined;            // 出错字段（param.K / size.L / edgebandThick …）
  constraintIndex?: number | undefined;  // CONSTRAINT：触发约束在模块 constraints 中的下标
  paramNames?: string[] | undefined;     // CONSTRAINT：约束表达式引用的参数名
  issues?: PanelIssue[] | undefined;     // EVAL：逐板件 issues 全量透传
  preflight?: PreflightReport | undefined; // PREFLIGHT_FAILED：完整报告（独立键，不复用 issues）
}
export type ApplyResult =
  | { ok: true; state: ProjectState; payload?: { csv: string; project: string; preflightWarnings?: PreflightIssue[] }
      | { csv: string; json: string; preflightWarnings?: PreflightIssue[] } }
  | { ok: false; error: CommandError };

const fail = (code: string, message: string, extra: Partial<CommandError> = {}): ApplyResult =>
  ({ ok: false, error: { code, message, ...extra } });
const clone = (s: ProjectState): ProjectState => structuredClone(s);
const FACE_PREFIX = (cabinetId: string): string => `${cabinetId}/`;

/**
 * 柜体 id 本身可能含 `/`（如 `C/N`），所以不能按第一个斜杠切。
 * 解析规则：在所有「已知柜体 id + `/` + 板件id（可带 `#实例号`）」的拆法里找，
 * 命中的拆法必须唯一；唯一才认，多个就不认（宁可报错也不猜）。
 */
export function splitBoardKey(
  key: string, cabinets: Record<string, { moduleId: string }>, modules: ReadonlyMap<string, CabinetModule>,
): { cabinetId: string; panelId: string; instance?: string } | null {
  let hit: { cabinetId: string; panelId: string; instance?: string } | null = null;
  for (const cabinetId of Object.keys(cabinets)) {
    if (!key.startsWith(`${cabinetId}/`)) continue;
    const rest = key.slice(cabinetId.length + 1);
    const hash = rest.indexOf('#');
    const panelId = hash < 0 ? rest : rest.slice(0, hash);
    const instance = hash < 0 ? undefined : rest.slice(hash + 1);
    if (!panelId || (instance !== undefined && !/^\d+$/.test(instance))) continue;
    const mod = modules.get(cabinets[cabinetId]!.moduleId);
    if (!mod?.panels.some(pd => pd.id === panelId)) continue;
    if (hit) return null;   // 拆法不唯一：不猜
    hit = { cabinetId, panelId, ...(instance === undefined ? {} : { instance }) };
  }
  return hit;
}

/**
 * 复制柜体：把逐板标记**复制**到新柜体前缀下，**原柜的标记必须原样保留**
 * （GPT 复验 N1：此前是"搬走"，复制一下原柜就回落默认面了）。
 */
function copyFaceMarks(s: ProjectState, from: string, to: string): void {
  if (!s.panelFaces) return;
  const next: NonNullable<ProjectState['panelFaces']> = { ...s.panelFaces };
  for (const [k, v] of Object.entries(s.panelFaces)) {
    if (k === from || k.startsWith(FACE_PREFIX(from)))
      next[`${to}${k.slice(from.length)}`] = structuredClone(v);
  }
  s.panelFaces = next;
}
/**
 * 删除柜体时只清**这个柜体**的标记。
 * 不能按 `startsWith('C/')` 清 —— 删 `C` 会误伤独立柜 `C/N` 的标记。
 * 用与 `set_panel_face` 同一套解析（唯一拆法才认）。
 */
function dropFaceMarks(s: ProjectState, cabinetId: string,
  cabinets: Record<string, { moduleId: string }>, modules: ReadonlyMap<string, CabinetModule>): void {
  if (!s.panelFaces) return;
  for (const k of Object.keys(s.panelFaces)) {
    const hit = splitBoardKey(k, cabinets, modules);
    if (hit?.cabinetId === cabinetId) delete s.panelFaces[k];
  }
  if (Object.keys(s.panelFaces).length === 0) delete s.panelFaces;
}

function toCmdError(e: unknown, ctx: { cabinetId?: string } = {}): ApplyResult {
  if (e instanceof z.ZodError) return fail('BAD_STRUCTURE',e.issues[0]?.message??e.message,{cabinetId:ctx.cabinetId,field:e.issues[0]?.path.join('.')});
  if (e instanceof StructureError) return fail('STRUCTURE', e.message, { cabinetId: ctx.cabinetId });
  if (e instanceof RulesLibMismatchError) return fail('RULES_LIB_MISMATCH', e.message, { cabinetId: ctx.cabinetId });
  if (e instanceof HoleError) return fail(e.code, e.message, { ...e.detail, cabinetId: ctx.cabinetId });
  if (e instanceof ModuleMismatchError) return fail('MODULE_MISMATCH', e.message, { cabinetId: ctx.cabinetId });
  if (e instanceof EvalError)
    return fail('EVAL', e.message, { cabinetId: ctx.cabinetId, issues: e.issues, field: e.issues[0]?.field });
  if (e instanceof ConstraintError)
    return fail('CONSTRAINT', e.message,
      { cabinetId: e.cabinetId ?? ctx.cabinetId, constraintIndex: e.constraintIndex, paramNames: e.paramNames });
  if (e instanceof ExportError) return fail('EXPORT', e.message, { errors: e.errors, cabinets: e.cabinets,
    ...(e.errors[0]?.connectionId ? { connectionId: e.errors[0].connectionId } : {}),
    ...(e.errors[0]?.boardId ? { boardId: e.errors[0].boardId } : {}) });
  throw e;
}

export function apply(
  state: ProjectState, raw: Command, modules: ReadonlyMap<string, CabinetModule>, context?: RulesContext, meta: { revision?: number } = {},
): ApplyResult {
  const parsed = CommandSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return fail('BAD_COMMAND', issue.message, { field: issue.path.join('.') });
  }
  const cmd = parsed.data;
  const library=modules; modules=resolveProjectModules(state,library);
  const guardRules = (mod: CabinetModule) => {
    if ((!mod.connections?.length && !mod.machiningRequirements?.length) || state.rulesLib === null) return;
    assertRulesLibCurrent(state, context);
    for (const connection of mod.connections ?? []) resolveRule(connection, state.rulesLib.enabled, context!);
  };

  switch (cmd.action) {
    case 'add_structure_feature':
    case 'update_structure_feature':
    case 'remove_structure_feature': {
      if(cmd.expectedRevision!==(meta.revision??0))return fail('STALE_REVISION','项目已变化，请重新打开结构编辑器');
      try {
        const op=cmd.action==='add_structure_feature'?'add':cmd.action==='update_structure_feature'?'update':'remove';
        return {ok:true,state:withStructureFeature(state,cmd.id,op,'feature' in cmd?cmd.feature:cmd.featureId,library)};
      }catch(e){return toCmdError(e,{cabinetId:cmd.id});}
    }
    case 'create_cabinet': {
      if (state.cabinets[cmd.id]) return fail('DUP_ID', `柜体 ${cmd.id} 已存在`);
      const mod = library.get(cmd.module);
      if (!mod) return fail('NO_MODULE', `未知柜型 ${cmd.module}`);
      try { guardRules(mod); evaluateCabinet(mod, cmd.id, cmd.params ?? {}, evalCtxOf(state)); }
      catch (e) { return toCmdError(e, { cabinetId: cmd.id }); }
      const s = clone(state);
      s.cabinets[cmd.id] = { id: cmd.id, moduleId: mod.id, moduleVersion: mod.version, moduleHash: moduleHash(mod), params: cmd.params ?? {}, instance: cmd.instance ? { ...cmd.instance } : { ...ZERO_POSE } };
      s.order.push(cmd.id);
      return { ok: true, state: s };
    }
    case 'set_param': {
      const inst = state.cabinets[cmd.id];
      if (!inst) return fail('NO_CABINET', `未知柜体 ${cmd.id}`);
      const mod = modules.get(inst.moduleId);
      if (!mod) return fail('NO_MODULE', `未知柜型 ${inst.moduleId}`);
      try { assertModuleCurrent(inst, mod); guardRules(mod); }
      catch (e) { return toCmdError(e, { cabinetId: cmd.id }); }
      const params = { ...inst.params, [cmd.key]: cmd.value };
      try { evaluateCabinet(mod, cmd.id, params, evalCtxOf(state)); }
      catch (e) { return toCmdError(e, { cabinetId: cmd.id }); }
      const s = clone(state);
      s.cabinets[cmd.id] = { ...inst, params };
      try { validateStructureCabinet(s,cmd.id,resolveProjectModules(s,library)); }
      catch(e){return toCmdError(e,{cabinetId:cmd.id});}
      return { ok: true, state: s };
    }
    case 'set_instance': {
      const inst = state.cabinets[cmd.id];
      if (!inst) return fail('NO_CABINET', `未知柜体 ${cmd.id}`);
      const mod = modules.get(inst.moduleId);
      if (!mod) return fail('NO_MODULE', `未知柜型 ${inst.moduleId}`);
      try { assertModuleCurrent(inst, mod); guardRules(mod); }
      catch (e) { return toCmdError(e, { cabinetId: cmd.id }); }
      const s = clone(state);
      s.cabinets[cmd.id] = { ...inst, instance: { x: cmd.x, y: cmd.y, z: cmd.z, rotY: cmd.rotY } };
      return { ok: true, state: s };
    }
    case 'delete_cabinet': {
      if (!state.cabinets[cmd.id]) return fail('NO_CABINET', `未知柜体 ${cmd.id}`);
      const s = clone(state);
      const cabinetsBefore = { ...state.cabinets };
      delete s.cabinets[cmd.id];
      s.order = s.order.filter(x => x !== cmd.id);
      // 不清的话，同 id 重建会让旧朝向标记复活；但要剔掉**已删除柜体**再解析，避免误伤 `C/N`
      const remaining = { ...s.cabinets, [cmd.id]: cabinetsBefore[cmd.id]! };
      dropFaceMarks(s, cmd.id, remaining, modules);
      if(state.cabinets[cmd.id]?.structure)for(const field of ['panelFaces','panelEdgebands'] as const){
        for(const key of Object.keys(s[field]??{}))if(key.startsWith(`${cmd.id}/`)&&/^[a-z0-9_]+(?:#[1-9]\d*)?$/.test(key.slice(cmd.id.length+1)))delete s[field]![key];
      }
      if(s.panelEdgebands)for(const key of Object.keys(s.panelEdgebands))if(splitBoardKey(key,remaining,modules)?.cabinetId===cmd.id)delete s.panelEdgebands[key];
      if (s.panelLabelMarks) {
        for (const key of Object.keys(s.panelLabelMarks))
          if (splitBoardKey(key, remaining, modules)?.cabinetId === cmd.id) delete s.panelLabelMarks[key];
        if (!Object.keys(s.panelLabelMarks).length) delete s.panelLabelMarks;
      }
      return { ok: true, state: s };
    }
    case 'duplicate_cabinet': {
      const inst = state.cabinets[cmd.id];
      if (!inst) return fail('NO_CABINET', `未知柜体 ${cmd.id}`);
      if (state.cabinets[cmd.newId]) return fail('DUP_ID', `柜体 ${cmd.newId} 已存在`);
      const mod = modules.get(inst.moduleId);
      if (!mod) return fail('NO_MODULE', `未知柜型 ${inst.moduleId}`);
      try { assertModuleCurrent(inst, mod); guardRules(mod); }
      catch (e) { return toCmdError(e, { cabinetId: cmd.id }); }
      const s = clone(state);
      s.cabinets[cmd.newId] = { ...structuredClone(inst), id: cmd.newId };
      if(inst.structure){
        const base=library.get(inst.structure.base.moduleId)!;
        const local=compileStructure(base,inst.structure,cmd.newId);
        s.cabinets[cmd.newId]!.moduleId=local.id;s.cabinets[cmd.newId]!.moduleHash=moduleHash(local);
      }
      s.order.push(cmd.newId);
      if(s.panelEdgebands)for(const [key,val] of Object.entries(state.panelEdgebands??{})){
        const hit=splitBoardKey(key,state.cabinets,modules);
        if(hit?.cabinetId===cmd.id)s.panelEdgebands[`${cmd.newId}${key.slice(cmd.id.length)}`]=structuredClone(val);
      }
      if (s.panelLabelMarks) {
        for (const [key, mark] of Object.entries(state.panelLabelMarks ?? {}))
          if (splitBoardKey(key, state.cabinets, modules)?.cabinetId === cmd.id)
            s.panelLabelMarks[`${cmd.newId}${key.slice(cmd.id.length)}`] = { ...mark };
      }
      copyFaceMarks(s, cmd.id, cmd.newId);   // 复制是**复制**，不是搬走：原柜标记必须原样留着
      return { ok: true, state: s };
    }
    case 'set_nest_settings': {
      const s = clone(state);
      Object.assign(s.nestSettings, Object.fromEntries(
        Object.entries(cmd).filter(([k]) => k !== 'action' && k !== 'edgeTrim' && cmd[k as keyof typeof cmd] !== undefined)));
      if (cmd.edgeTrim) for (const edge of ['F', 'B', 'L', 'R'] as const) {
        const value = cmd.edgeTrim[edge];
        if (value !== undefined) s.nestSettings.edgeTrim[edge] = value;
      }
      return { ok: true, state: s };
    }
    case 'set_rules_lib': {
      if (!context) return fail('BAD_COMMAND', 'set_rules_lib 必须显式提供规则依赖上下文');
      const previous = state.rulesLib?.enabled ?? [], ids = [...new Set(cmd.ids)].sort();
      let enabled: string[];
      try {
        if (cmd.op === 'accept') {
          if (state.rulesLib === null || JSON.stringify(ids) !== JSON.stringify([...previous].sort()))
            return fail('BAD_COMMAND', 'accept 的 ids 必须明确匹配当前全部 enabled');
          enabled = [...previous].sort();
        } else if (cmd.op === 'enable') {
          assertRulesLibCurrent(state, context); enabled = [...new Set([...previous, ...ids])].sort();
        } else {
          if (ids.some(id => !previous.includes(id))) return fail('BAD_COMMAND', 'disable 包含未启用的 ruleId');
          // 失配态下 disable 也必须先 accept：否则「先禁用全部 → 再启用」会把变更后的规则内容
          // 静默盖上新指纹，绕过 accept 门（review P1-1 已复现）。与 M1「失配时编辑入口全拒、
          // 仅删除放行」同口径；规则文件读不到时 accept 本就失败，不存在把人卡死的新死路。
          assertRulesLibCurrent(state, context);
          enabled = previous.filter(id => !ids.includes(id)).sort();
        }
        const fingerprint = enabled.length ? rulesLibFingerprint(enabled, context) : null;
        const s = clone(state); s.rulesLib = { enabled, fingerprint };
        return { ok: true, state: s };
      } catch (e) { return fail('BAD_COMMAND', (e as Error).message); }
    }
    case 'set_machining_default': {
      const s = clone(state);
      if (cmd.face === null) delete s.defaultMachiningFace;
      else s.defaultMachiningFace = cmd.face;
      return { ok: true, state: s };
    }
    case 'set_panel_face': {
      if (cmd.machiningFace === undefined && cmd.visibleFace === undefined)
        return fail('BAD_COMMAND', 'set_panel_face 至少要给 machiningFace 或 visibleFace');
      // 必须指向真实板：柜体存在、柜型存在、板件 id 在该柜型里存在。
      // 柜体 id 允许含 `/`（如 `C/N`），所以按唯一拆法解析，不按第一个斜杠切（GPT 复验 N1）。
      const target = splitBoardKey(cmd.panelId, state.cabinets, modules);
      if (!target) return fail('BAD_COMMAND', `板件 id 无法唯一解析到「柜体/板件」：${cmd.panelId}`);
      const cabId = target.cabinetId;
      if (!state.cabinets[cabId]) return fail('NO_CABINET', `未知柜体 ${cabId}`);
      const s = clone(state);
      const marks = s.panelFaces ?? (s.panelFaces = {});
      const mark = { ...(marks[cmd.panelId] ?? {}) };
      if (cmd.machiningFace === null) delete mark.machiningFace;
      else if (cmd.machiningFace !== undefined) mark.machiningFace = cmd.machiningFace;
      if (cmd.visibleFace === null) delete mark.visibleFace;
      else if (cmd.visibleFace !== undefined) mark.visibleFace = cmd.visibleFace;
      if (mark.machiningFace === undefined && mark.visibleFace === undefined) delete marks[cmd.panelId];
      else marks[cmd.panelId] = mark;
      if (Object.keys(marks).length === 0) delete s.panelFaces;
      return { ok: true, state: s };
    }
    case 'set_panel_edgeband': {
      const target = splitBoardKey(cmd.panelId, state.cabinets, modules);
      if (!target) return fail('BAD_COMMAND', `板件 id 无法唯一解析到「柜体/板件」：${cmd.panelId}`);
      if (!state.cabinets[target.cabinetId]) return fail('NO_CABINET', `未知柜体 ${target.cabinetId}`);
      const s = clone(state);
      if (cmd.edges === null) {
        if (s.panelEdgebands) {
          delete s.panelEdgebands[cmd.panelId];
          if (Object.keys(s.panelEdgebands).length === 0) delete s.panelEdgebands;
        }
      } else {
        const marks = s.panelEdgebands ?? (s.panelEdgebands = {});
        marks[cmd.panelId] = { F: cmd.edges.F, B: cmd.edges.B, L: cmd.edges.L, R: cmd.edges.R };
      }
      return { ok: true, state: s };
    }
    case 'set_panel_label': {
      const target = splitBoardKey(cmd.panelId, state.cabinets, modules);
      if (!target || target.instance !== undefined)
        return fail('BAD_COMMAND', `标签工艺标注需要真实源板件 ID：${cmd.panelId}`);
      const s = clone(state);
      if (cmd.mark && (cmd.mark.note || cmd.mark.irregular)) {
        const marks = s.panelLabelMarks ?? (s.panelLabelMarks = {});
        marks[cmd.panelId] = { ...cmd.mark };
      } else if (s.panelLabelMarks) {
        delete s.panelLabelMarks[cmd.panelId];
        if (!Object.keys(s.panelLabelMarks).length) delete s.panelLabelMarks;
      }
      return { ok: true, state: s };
    }
    case 'export_holes': {
      if (!context) return fail('BAD_COMMAND', '孔位导出需要显式规则库上下文');
      try {
        const allowPartial = cmd.allowPartial === true;
        const manifest = buildHoleManifest(state, modules, context, { revision: meta.revision ?? 0,
          ...(cmd.allowPartial === undefined ? {} : { allowPartial: cmd.allowPartial }) });
        const holesCsv = holesToCsv(manifest);
        // allowPartial 是显式放行未配置孔：preflight 完整性闸与之冲突，跳过（CLI --allow-partial 同一协议，T6 先例）
        if (allowPartial) return { ok: true, state, payload: { json: JSON.stringify(manifest, null, 2), csv: holesCsv } };
        const report = runPreflight({ target: 'holes', state, modules, context,
          revision: meta.revision ?? 0, candidates: { holesCsv } });
        if (!report.ok) return fail('PREFLIGHT_FAILED', '出单前自检未通过', { preflight: report });
        return { ok: true, state, payload: { json: JSON.stringify(manifest, null, 2), csv: holesCsv,
          ...(report.warnings.length ? { preflightWarnings: report.warnings } : {}) } };
      } catch (e) { return toCmdError(e); }
    }
    case 'export_cutlist': {
      try {
        const panels = buildCutlist(state, modules, context);
        const csv = toCsv(panels);
        const report = runPreflight({ target: 'cutlist', state, modules,
          ...(context ? { context } : {}),   // exactOptionalPropertyTypes：不显式传 undefined
          revision: meta.revision ?? 0, candidates: { cutlistCsv: csv } });
        if (!report.ok) return fail('PREFLIGHT_FAILED', '出单前自检未通过', { preflight: report });
        return { ok: true, state, payload: { csv, project: toProjectJson(state, context),
          ...(report.warnings.length ? { preflightWarnings: report.warnings } : {}) } };
      } catch (e) { return toCmdError(e); }
    }
    case 'import_project':
    case 'new_project':
      return fail('SESSION_SCOPE', `${cmd.action} 替换整个会话，由会话层（Session.dispatch）处理，不走 apply 纯函数通道`);
  }
}

export class History {
  private past: ProjectState[] = [];
  private future: ProjectState[] = [];
  constructor(public current: ProjectState) {}
  apply(cmd: Command, modules: ReadonlyMap<string, CabinetModule>, context?: RulesContext, meta: { revision?: number } = {}): ApplyResult {
    const r = apply(this.current, cmd, modules, context, meta);
    if (r.ok && r.state !== this.current) {
      this.past.push(this.current); this.future = []; this.current = r.state;
    }
    return r;
  }
  undo(): boolean {
    const prev = this.past.pop();
    if (!prev) return false;
    this.future.push(this.current); this.current = prev; return true;
  }
  redo(): boolean {
    const nxt = this.future.pop();
    if (!nxt) return false;
    this.past.push(this.current); this.current = nxt; return true;
  }
  // 只暴露布尔，不暴露历史栈（spec §3.1）；供 buildView 的 hist 参数使用
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
}
