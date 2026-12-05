import { z } from 'zod';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { GrooveInstanceSchema } from './grooves';

export class ModuleError extends Error {
  constructor(message: string, readonly file?: string, readonly field?: string) {
    super(message); this.name = 'ModuleError';
  }
}

const EdgeState = z.union([z.literal(0), z.literal(1), z.literal('follow')]);

export const OrientSchema = z.enum([
  // 名 → 带符号轴基（l̂×ŵ=t̂，右手系，无反射；spec §2.2 钉死表，新增枚举值必须同步补 T4 faceAxes 往返测试）
  'upright',      // l̂=+X ŵ=+Y t̂=+Z
  'horizontal',   // l̂=+X ŵ=+Z t̂=−Y
  'front',        // l̂=+Y ŵ=−X t̂=+Z（门与背板同基不同位）
  'side',         // l̂=+Y ŵ=+Z t̂=+X
  'endlcap',      // l̂=+Z ŵ=+Y t̂=−X
  'front_rev',    // l̂=+Y ŵ=+X t̂=−Z（front 绕 L 180°）
  'horizontal_rev', // l̂=+X ŵ=−Z t̂=+Y
  'upright_rev',  // l̂=+X ŵ=−Y t̂=−Z
  'endlcap_rev',  // l̂=+Z ŵ=−Y t̂=+X
  'side_rev',     // l̂=+Y ŵ=−Z t̂=−X
]);
export type Orient = z.infer<typeof OrientSchema>;
export const PanelKindSchema = z.enum(['door', 'back', 'side', 'shelf', 'toekick', 'deco']);
export type PanelKind = z.infer<typeof PanelKindSchema>;
export const RESERVED_SYMBOLS = ['PL', 'PW', 'PT', 'PI', 'PN'] as const;

const PoseCenterSchema = z.object({
  x: z.string().min(1), y: z.string().min(1), z: z.string().min(1),
}).passthrough(); // 未知键须存活到 superRefine 才能给出字段级拒收消息
// 不用 .strict()：未知键要在 superRefine 里给出字段级消息（rotate/level 含迁移说明）
const PoseSchema = z.object({
  center: PoseCenterSchema.optional(),
  orient: OrientSchema.optional(),
  at: z.string().optional(),
  bay: z.enum(['left', 'right']).optional(),
}).passthrough();
const POSE_KNOWN_KEYS = new Set(['center', 'orient', 'at', 'bay']);
export type PanelPose = z.infer<typeof PoseSchema>;

// 新 M3 数据严格拒收未知键，防止连接/轮廓字段拼错后静默消失。
function strictObject<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape, { errorMap: (issue, ctx) => ({ message:
    issue.code === z.ZodIssueCode.unrecognized_keys ? `未知键：${issue.keys.join('、')}` : ctx.defaultError,
  }) }).strict();
}
export const FaceNameSchema = z.enum(['A', 'B']);
export type FaceName = z.infer<typeof FaceNameSchema>;
export const Vec3Schema = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
export type Vec3T = z.infer<typeof Vec3Schema>;
export const NativeTransformSchema = strictObject({
  origin: Vec3Schema, xAxis: Vec3Schema, yAxis: Vec3Schema, zAxis: Vec3Schema,
}).superRefine((frame, ctx) => {
  const used = new Set<number>();
  for (const key of ['xAxis', 'yAxis', 'zAxis'] as const) {
    const axis = frame[key];
    const index = axis.findIndex(v => Math.abs(v) === 1);
    if (index < 0 || axis.some((v, i) => i !== index && v !== 0) || used.has(index)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'nativeTransform 必须是可逆的带符号轴置换（每轴一个 ±1，轴不得重复）' });
    }
    used.add(index);
  }
});
export type NativeTransform = z.infer<typeof NativeTransformSchema>;
export const OutlinePointSchema = z.union([z.number().finite(), z.string().min(1)]);
export const LineOutlineSegmentSchema = strictObject({
  segmentId: z.string().min(1), type: z.literal('line'),
  from: z.tuple([OutlinePointSchema, OutlinePointSchema]),
  to: z.tuple([OutlinePointSchema, OutlinePointSchema]),
});
// 圆弧段必须自带原生几何；缺 center/radius/direction 的"裸 arc"按 HOLE_UNSUPPORTED_ARC 拒收，
// 与被 schema 拦下的情况保持同一错误码。字段在 branch 中可选、由 union 级 superRefine 显式拒收：
// 缺键错误的默认消息不经过对象 errorMap，显式 message 才能保住错误码；
// discriminatedUnion 又要求 branch 必须是裸 ZodObject，故 refine 挂在 union 上。
export const ArcOutlineSegmentSchema = strictObject({
  segmentId: z.string().min(1), type: z.literal('arc'),
  from: z.tuple([OutlinePointSchema, OutlinePointSchema]),
  to: z.tuple([OutlinePointSchema, OutlinePointSchema]),
  center: z.tuple([OutlinePointSchema, OutlinePointSchema]).optional(),
  radius: OutlinePointSchema.optional(),
  direction: z.enum(['cw', 'ccw']).optional(),
});
export const OutlineSegmentSchema = z.discriminatedUnion('type', [
  LineOutlineSegmentSchema, ArcOutlineSegmentSchema,
]).superRefine((segment, ctx) => {
  if (segment.type === 'arc' &&
      (segment.center === undefined || segment.radius === undefined || segment.direction === undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['center'],
      message: 'HOLE_UNSUPPORTED_ARC：圆弧段必须给出原生几何 center/radius/direction' });
});
export const OutlineRingSchema = strictObject({
  ringId: z.string().min(1), kind: z.enum(['outer', 'inner']),
  segments: z.array(OutlineSegmentSchema).min(3),
});
export const OutlineSchema = strictObject({ rings: z.array(OutlineRingSchema).min(1) })
  .superRefine((outline, ctx) => {
    const rings = new Set<string>(), segments = new Set<string>();
    outline.rings.forEach((ring, ri) => {
      if (rings.has(ring.ringId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rings', ri, 'ringId'], message: `ringId 重复：${ring.ringId}` });
      rings.add(ring.ringId);
      ring.segments.forEach((segment, si) => {
        if (segments.has(segment.segmentId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rings', ri, 'segments', si, 'segmentId'], message: `segmentId 重复：${segment.segmentId}` });
        segments.add(segment.segmentId);
      });
    });
  });
export type Outline = z.infer<typeof OutlineSchema>;
// 几何厚面符号与三种业务面语义分离。业务字段引用原生 BAN A/B；缺省/空均不猜测。
export const FacesDeclSchema = strictObject({
  aFaceSign: z.union([z.literal(1), z.literal(-1)]),
  assemblyOutsideFace: FaceNameSchema.nullable().optional(),
  textureFrontFace: FaceNameSchema.nullable().optional(),
  machineFirstFace: FaceNameSchema.nullable().optional(),
});
const FormulaNumberSchema = z.union([z.number().finite(), z.string().min(1)]);
export const StationSpecSchema = z.discriminatedUnion('mode', [
  strictObject({ mode: z.literal('equal'), count: z.union([z.number().int().positive(), z.string().min(1)]), e0: FormulaNumberSchema, e1: FormulaNumberSchema }),
  strictObject({ mode: z.literal('explicit'), list: z.array(strictObject({ segment: z.number().int().min(0), station: FormulaNumberSchema })).min(1) }),
]);
export type StationSpec = z.infer<typeof StationSpecSchema>;
export const ConnectionSchema = strictObject({
  connectionId: z.string().min(1), hardwareProfileId: z.string().min(1),
  edge: strictObject({ panelId: z.string().min(1), instance: z.number().int().positive(), surfaceId: z.string().min(1) }),
  receiver: strictObject({ panelId: z.string().min(1), instance: z.number().int().positive(), face: FaceNameSchema }),
  cupFace: FaceNameSchema,
  contact: strictObject({ origin: Vec3Schema, stationAxis: Vec3Schema, inward: Vec3Schema,
    segments: z.array(strictObject({ from: z.number().finite(), to: z.number().finite() })).min(1) }),
  stations: StationSpecSchema,
}).superRefine((connection, ctx) => {
  const { contact, stations } = connection;
  for (const key of ['stationAxis', 'inward'] as const) {
    if (Math.hypot(...contact[key]) === 0) ctx.addIssue({ code: z.ZodIssueCode.custom,
      path: ['contact', key], message: `contact.${key} 必须是非零向量` });
  }
  const scale = Math.hypot(...contact.stationAxis) * Math.hypot(...contact.inward);
  const dot = contact.stationAxis.reduce((sum, v, i) => sum + v * contact.inward[i]!, 0);
  if (!Number.isFinite(scale) || !Number.isFinite(dot) || (scale > 0 && Math.abs(dot / scale) > 1e-9)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['contact', 'inward'], message: 'contact.inward 必须与 stationAxis 正交（有限向量）' });
  }
  contact.segments.forEach((segment, i) => {
    if (segment.from >= segment.to || (i > 0 && segment.from <= contact.segments[i - 1]!.to)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['contact', 'segments', i], message: 'segments 必须 from < to、升序且不交叠（不可共享边界）' });
    }
  });
  if (stations.mode === 'explicit') stations.list.forEach((station, i) => {
    if (station.segment >= contact.segments.length) ctx.addIssue({ code: z.ZodIssueCode.custom,
      path: ['stations', 'list', i, 'segment'], message: 'segment 索引超出 contact.segments 范围' });
  });
});
export type ConnectionDef = z.infer<typeof ConnectionSchema>;

/** 已知必须加工但M3没有生成器的需求；不能伪造cam连接，也不能静默省掉。 */
export const MachiningRequirementSchema = strictObject({
  requirementId: z.string().min(1), panelId: z.string().min(1), instance: z.number().int().positive(),
  kind: z.enum(['hinge_cup', 'slide_mount', 'shelf_pin', 'other']), quantity: z.number().int().positive(),
  profileId: z.string().min(1).optional(), face: FaceNameSchema.optional(),
  evidence: strictObject({ source: z.string().min(1), status: z.enum(['verified', 'pending', 'unknown']) }),
  /** Frozen native face-hole contract for a bounded pilot, not a generic profile evaluator. */
  explicitFaceHoles: z.array(strictObject({ id:z.string().min(1),face:FaceNameSchema,
    x:z.number().finite(),y:z.number().finite(),diameter:z.number().finite().positive(),depth:z.number().finite().positive() })).optional(),
});
export type MachiningRequirement = z.infer<typeof MachiningRequirementSchema>;


// 连接求值的扁平键合同（T5 消费，不是对象属性访问）：
// [panelId.PL]/[panelId.PW]/[panelId.PT] = 板级成品长/宽/厚，PH 是 PL 别名。
// qty 各实体尺寸相同；选择器 instance 确定 cab/panel 或 cab/panel#i。
// cabinetScope 为底，后注入两板扁平键；params 不允许点号，故名称空间不冲突。
// 裸 PL/PW/PT/PI/PN 为展开板保留；公式 tokenizer 将方括号内整体作为键读取。

const ParamDef = z.object({
  label: z.string().min(1),
  default: z.number(),
  min: z.number(),
  max: z.number(),
}).refine(d => d.min <= d.default && d.default <= d.max, {
  message: '默认值必须落在 [min, max] 区间内（需 min <= default <= max）',
});

export const ModuleSchema = strictObject({
  id: z.string().regex(/^[a-z0-9_]+$/, 'id 只能含小写字母/数字/下划线'),
  name: z.string().min(1),
  doc: z.string().min(1),
  version: z.number().int().positive(),
  params: z.record(z.string().regex(/^[A-Z][A-Z0-9]*$/), ParamDef),
  globals: z.record(z.string(), z.object({ label: z.string().min(1), default: z.number() })).optional(),
  panels: z.array(strictObject({
    id: z.string().regex(/^[a-z0-9_]+$/),
    name: z.string().min(1),
    thickness: z.string().min(1),
    material: z.string().min(1),
    size: z.object({ L: z.string().min(1), W: z.string().min(1) }),
    grain: z.enum(['length', 'width', 'free']),
    edgeband: z.object({ F: EdgeState, B: EdgeState, L: EdgeState, R: EdgeState }),
    qty: z.number().int().positive(),
    // 柜内位姿：v1.4 结构化 {center,orient} 或 legacy 快捷 {at?,bay?}；互斥/未知键/rotate/level 在 superRefine 拒收
    pose: PoseSchema.optional(),
    kind: PanelKindSchema.optional(),
    // 原生轮廓真实边段ID；不依赖段数组顺序，F/B/L/R仅保留矩形兼容含义。
    edgebandBySegment: z.record(z.string().min(1), EdgeState).optional(),
    outline: OutlineSchema.optional(),
    faces: FacesDeclSchema.optional(),
    nativeTransform: NativeTransformSchema.optional(),
    faceEvidence: z.enum(['verified', 'unverified']).optional(),
  })).min(1),
  connections: z.array(ConnectionSchema).optional(),
  machiningRequirements: z.array(MachiningRequirementSchema).optional(),
  grooves: z.array(GrooveInstanceSchema).optional(),
  constraints: z.array(z.object({ expr: z.string().min(1), error: z.string().min(1) })).optional(),
}).superRefine((mod, ctx) => {
  const seen = new Map<string, number>();
  mod.panels.forEach((p, i) => {
    const first = seen.get(p.id);
    if (first === undefined) seen.set(p.id, i);
    else ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['panels', i, 'id'],
      message: `板件 id 重复：${p.id}（首次出现在 panels[${first}]）`,
    });
  });
  mod.panels.forEach((panel, i) => {
    if (!panel.edgebandBySegment) return;
    const ids = new Set(panel.outline
      ? panel.outline.rings.flatMap(r => r.segments.map(segment => segment.segmentId))
      : ['S0', 'S1', 'S2', 'S3']);
    for (const id of Object.keys(panel.edgebandBySegment)) if (!ids.has(id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'edgebandBySegment', id],
        message: `封边引用不存在的轮廓 segmentId：${id}` });
    }
  });
  const connectionIds = new Set<string>();
  mod.connections?.forEach((connection, i) => {
    if (connectionIds.has(connection.connectionId)) ctx.addIssue({ code: z.ZodIssueCode.custom,
      path: ['connections', i, 'connectionId'], message: `connectionId 重复：${connection.connectionId}` });
    connectionIds.add(connection.connectionId);
    for (const selector of ['edge', 'receiver'] as const) {
      const ref = connection[selector], panel = mod.panels.find(p => p.id === ref.panelId);
      if (!panel) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['connections', i, selector, 'panelId'], message: `panelId 不存在：${ref.panelId}` });
      else if (ref.instance > panel.qty) ctx.addIssue({ code: z.ZodIssueCode.custom,
        path: ['connections', i, selector, 'instance'], message: `instance ${ref.instance} 超出板件 ${ref.panelId} 的 qty ${panel.qty}` });
    }
    const prefix = `${connection.edge.panelId}.`;
    if (!connection.edge.surfaceId.startsWith(prefix) || connection.edge.surfaceId.length === prefix.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['connections', i, 'edge', 'surfaceId'], message: `surfaceId 必须以 ${prefix} 为前缀并带非空边段 id` });
    }
  });
  const requirementIds = new Set<string>();
  mod.machiningRequirements?.forEach((requirement, i) => {
    if (requirementIds.has(requirement.requirementId) || connectionIds.has(requirement.requirementId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['machiningRequirements', i, 'requirementId'],
        message: `加工需求ID重复或与连接ID冲突：${requirement.requirementId}` });
    }
    requirementIds.add(requirement.requirementId);
    const panel = mod.panels.find(p => p.id === requirement.panelId);
    if (!panel) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['machiningRequirements', i, 'panelId'], message: `panelId 不存在：${requirement.panelId}` });
    else if (requirement.instance > panel.qty) ctx.addIssue({ code: z.ZodIssueCode.custom,
      path: ['machiningRequirements', i, 'instance'], message: `instance ${requirement.instance} 超出板件 ${panel.id} 的 qty ${panel.qty}` });
  });
  const grooveIds = new Set<string>();
  mod.grooves?.forEach((slot, i) => {
    if (grooveIds.has(slot.grooveId)) ctx.addIssue({ code: 'custom', path: ['grooves', i, 'grooveId'],
      message: `GROOVE_ID：槽实例ID重复：${slot.grooveId}` });
    grooveIds.add(slot.grooveId);
    if (requirementIds.has(slot.requirementId) || connectionIds.has(slot.requirementId))
      ctx.addIssue({ code: 'custom', path: ['grooves', i, 'requirementId'], message: 'GROOVE_ID：槽需求ID与既有需求/连接冲突' });
    requirementIds.add(slot.requirementId);
    const prefix = `${slot.cabinetId}/`;
    const boardKey = slot.sourceBoardId.startsWith(prefix) ? slot.sourceBoardId.slice(prefix.length).replace(/#\d+$/, '') : '';
    const panel = mod.panels.find(item => item.id === boardKey);
    if (!boardKey || !panel)
      ctx.addIssue({ code: 'custom', path: ['grooves', i, 'sourceBoardId'],
        message: `GROOVE_BOARD：槽引用板件不存在：${slot.sourceBoardId}` });
    else if (slot.scope.purpose === 'back-panel-9') {
      if (panel.kind === 'back') ctx.addIssue({ code: 'custom', path: ['grooves', i, 'sourceBoardId'],
        message: 'GROOVE_BACK_TARGET：9mm插槽背板的槽必须位于相接板，不得开在背板自身' });
      const thickness = Number(panel.thickness);
      if (!Number.isFinite(thickness) || thickness !== 18 || slot.geometry.boardThicknessMm !== 18)
        ctx.addIssue({ code: 'custom', path: ['grooves', i, 'geometry', 'boardThicknessMm'],
          message: 'GROOVE_BACK_THICKNESS：当前9mm背板槽证据仅适用于明确18mm相接板' });
    }
  });
  const reservedHit = [...Object.keys(mod.params), ...Object.keys(mod.globals ?? {})]
    .filter(k => (RESERVED_SYMBOLS as readonly string[]).includes(k));
  if (reservedHit.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['params'],
    message: `保留符号 ${reservedHit.join('/')} 不得作为参数或全局量名称（[PL]/[PW]/[PT]/[PI]/[PN] 由位姿求值器注入）` });
  mod.panels.forEach((p, i) => {
    if (!p.pose) return;
    for (const k of Object.keys(p.pose)) {
      if (k === 'rotate' || k === 'level') ctx.addIssue({ code: z.ZodIssueCode.custom,
        path: ['panels', i, 'pose', k],
        message: `pose.${k} 已废弃（v1.4 起从未被消费的键加载即拒收）：请改用 pose.center + pose.orient 显式表达位姿` });
      else if (!POSE_KNOWN_KEYS.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom,
        path: ['panels', i, 'pose', k], message: `pose 未知键：${k}` });
    }
    if (p.pose.center) {
      for (const k of Object.keys(p.pose.center)) {
        if (!['x', 'y', 'z'].includes(k)) ctx.addIssue({ code: z.ZodIssueCode.custom,
          path: ['panels', i, 'pose', 'center', k], message: `pose.center 未知键：${k}` });
      }
    }
    const hasC = p.pose.center !== undefined, hasL = p.pose.at !== undefined || p.pose.bay !== undefined;
    if (hasC && hasL) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'pose'],
      message: 'explicit pose（center）与 legacy 快捷（at/bay）不得混写' });
    if (hasC && p.pose.orient === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom,
      path: ['panels', i, 'pose', 'orient'], message: '有 pose.center 必须有 pose.orient' });
    if (!hasC && p.pose.orient !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom,
      path: ['panels', i, 'pose', 'center'], message: '有 pose.orient 必须有 pose.center' });
  });
});

export type CabinetModule = z.infer<typeof ModuleSchema>;
export type PanelDef = CabinetModule['panels'][number];

// 内容指纹（GPT 复核 F-C）：对公式相关面做键排序稳定序列化后 SHA-1 取前 12 位。
// 覆盖 panels 全字段 + constraints + params 每键 {default,min,max}（不含 label，改文案不破存档）
// + globals 每键 default；id/name/doc/version/label 变更均不改指纹。
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}

export function moduleHash(mod: CabinetModule): string {
  const face: Record<string, unknown> = {
    panels: mod.panels,
    constraints: mod.constraints ?? [],
    params: Object.fromEntries(
      Object.entries(mod.params).map(([k, d]) => [k, { default: d.default, min: d.min, max: d.max }])),
    globals: mod.globals
      ? Object.fromEntries(Object.entries(mod.globals).map(([k, g]) => [k, { default: g.default }]))
      : {},
  };
  // v2：缺省不注入 connections，保证旧模板指纹不变；新段/面/轮廓在 panels 中自然覆盖。
  if (mod.connections !== undefined) face.connections = mod.connections;
  if (mod.machiningRequirements !== undefined) face.machiningRequirements = mod.machiningRequirements;
  if (mod.grooves !== undefined) face.grooves = [...mod.grooves].sort((a, b) => a.grooveId.localeCompare(b.grooveId));
  return createHash('sha1').update(stableStringify(face)).digest('hex').slice(0, 12);
}

export function loadModule(path: string): CabinetModule {
  let raw: unknown;
  const file = basename(path);
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { throw new ModuleError(`文件 ${file} · JSON 解析失败：${(e as Error).message}`, file); }
  const r = ModuleSchema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0]!;
    const issuePath = issue.code === z.ZodIssueCode.unrecognized_keys
      ? [...issue.path, issue.keys[0]!] : issue.path;
    const field = issuePath.join('.');
    throw new ModuleError(`文件 ${file} · 字段 ${field} · ${issue.message}`, file, field);
  }
  return r.data;
}

export function loadModuleDir(dir: string): ReadonlyMap<string, CabinetModule> {
  const map = new Map<string, CabinetModule>();
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('_'))) {
    const m = loadModule(join(dir, f));
    if (map.has(m.id)) throw new ModuleError(`模块 id 重复：${m.id}（${f}）`);
    map.set(m.id, m);
  }
  return map;
}
