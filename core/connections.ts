import { cabinetScope, evaluateCabinet, EvalError, type EvalContext, type Panel } from './cabinet';
import { layoutCabinet, type EntityPlacement } from './layout';
import type { CabinetModule, ConnectionDef, FaceName, NativeTransform, PanelDef } from './module';
import { applyInstanceToPlacement, type Vec3 } from './pose';
import { ZERO_POSE, type CabinetPose } from './store';
import { evalOutline, pointInRing, pointOnBoundary, segmentById, validateRings, type EvaluatedOutline, type Pt2 } from './outline';
import { nativeDimensionsOf, nativeToCanonical, canonicalToNative, type BoardDimensions } from './board-frame';
import { generateCamTriplet, resolveStations, type HardwareProfile, type TripletHole } from './holes';
import { HoleError } from './hole-errors';
import { checkCamTripletRecords } from './cam-integrity';
export { nativeToCanonical, canonicalToNative, nativeDimensionsOf } from './board-frame';

export interface CanonicalFrame {
  center: Vec3; l: Vec3; w: Vec3; t: Vec3; sigma: 1 | -1; L: number; W: number; T: number;
}
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (p: Vec3, u: Vec3, k: number): Vec3 => p.map((v, i) => v + u[i]! * k) as Vec3;
const sub = (a: Vec3, b: Vec3): Vec3 => a.map((v, i) => v - b[i]!) as Vec3;
const norm = (p: Vec3) => Math.hypot(...p);
const checkedPoint = (p: Vec3): Vec3 => {
  if (p.length !== 3 || !p.every(Number.isFinite)) throw new HoleError('HOLE_PAIR_NOT_TOUCHING', '装配变换坐标非有限或溢出', { field: 'frame' });
  return p.map(v => v + 0) as Vec3;
};
export function canonicalFrameOf(e: EntityPlacement, aFaceSign: 1 | -1, dims: BoardDimensions): CanonicalFrame {
  if (![...e.center, ...e.faceAxes.l, ...e.faceAxes.w, ...e.faceAxes.t, dims.L, dims.W, dims.T].every(Number.isFinite) ||
    ![dims.L, dims.W, dims.T].every(v => v > 0) || [e.faceAxes.l, e.faceAxes.w, e.faceAxes.t].some(v => Math.abs(norm(v) - 1) > 1e-9) ||
    Math.abs(dot(e.faceAxes.l, e.faceAxes.w)) > 1e-9 || Math.abs(dot(e.faceAxes.l, e.faceAxes.t)) > 1e-9 || Math.abs(dot(e.faceAxes.w, e.faceAxes.t)) > 1e-9) {
    throw new HoleError('HOLE_PAIR_NOT_TOUCHING', '实体框架必须为有限正交单位基及正成品尺寸', { boardId: e.entityId, field: 'frame' });
  }
  return { center: [...e.center], l: [...e.faceAxes.l], w: [...e.faceAxes.w], t: [...e.faceAxes.t], sigma: aFaceSign, ...dims };
}
export function banToWorld([X, Y, Z]: Vec3, f: CanonicalFrame): Vec3 {
  checkedPoint([X, Y, Z]);
  return checkedPoint(add(add(add(f.center, f.l, Y - f.L / 2), f.w, X - f.W / 2), f.t, f.sigma * (Z + f.T / 2)));
}
export function worldToBan(p: Vec3, f: CanonicalFrame): Vec3 {
  const q = checkedPoint(sub(checkedPoint(p), f.center));
  return checkedPoint([dot(q, f.w) + f.W / 2, dot(q, f.l) + f.L / 2, f.sigma * dot(q, f.t) - f.T / 2]);
}
const canonicalVectorToWorld = ([x, y, z]: Vec3, f: CanonicalFrame): Vec3 =>
  [0, 1, 2].map(i => x * f.w[i]! + y * f.l[i]! + f.sigma * z * f.t[i]!) as Vec3;

export interface HoleRecord {
  holeId: string; boardId: string; connectionId: string;
  kind: 'HoleV' | 'HoleH' | 'SlotL'; type?: 'HoleV' | 'HoleH' | 'SlotL';
  face: FaceName;
  /** BAN原生加工面；face仍是AB参考杯面。边孔LRDU依据原生钻向。 */
  nativeFace?: 'A' | 'B' | 'L' | 'R' | 'U' | 'D'; edgeSurfaceId?: string;
  faceEvidence: 'verified' | 'unverified'; diameter: number; depth: number;
  start: Vec3; end: Vec3; repeat: number;
  role?: 'cup' | 'rod' | 'receiver'; stationId?: string;
  provenance: { hardwareProfileId: string; ruleId: string };
}
export interface ExpandResult { holes: HoleRecord[]; errors: HoleError[]; warnings: HoleError[] }
export interface ConnectionOptions {
  instance?: CabinetPose; params?: Record<string, number>; contactTol?: number;
  /** 产品入口传规则选择结果；键为模块内 connectionId，几何独立测试可不传。 */
  ruleIdMap?: ReadonlyMap<string, string>;
}
/** 所有轮廓/孔/边标签均以原生BAN为局部坐标；实体定位使用Fcan∘nt一次。 */
export interface BoardGeometry extends BoardDimensions {
  boardId: string; panel: Panel; definition: PanelDef; placement: EntityPlacement;
  frame: CanonicalFrame; nativeTransform?: NativeTransform; outline: EvaluatedOutline;
  faceEvidence: 'verified' | 'unverified';
  /** 原生BAN框架内的纹向单位向量；free为null，来源仍保留在definition.grain。 */
  grainDirection: Vec3 | null;
  edgebandSource: { frame: 'canonical'; values: Panel['edgeband'] };
  toWorld(p: Vec3): Vec3; fromWorld(p: Vec3): Vec3; vectorToWorld(v: Vec3): Vec3; faceNormal(face: FaceName): Vec3;
}
function withFlatDimensions(scope: Record<string, number>, mod: CabinetModule, panels: Panel[]): Record<string, number> {
  const out = { ...scope };
  for (const p of panels) {
    const id = mod.panels[p.panelIndex]!.id;
    Object.assign(out, { [`${id}.PL`]: p.length, [`${id}.PH`]: p.length, [`${id}.PW`]: p.width, [`${id}.PT`]: p.thickness });
  }
  return out;
}
export function buildBoardMaterials(mod: CabinetModule, cabinetId: string, ctx: EvalContext,
  opts: ConnectionOptions = {}): Map<string, BoardGeometry> {
  const params = opts.params ?? {}, panels = evaluateCabinet(mod, cabinetId, params, ctx);
  const scope = withFlatDimensions(cabinetScope(mod, params, ctx, cabinetId), mod, panels);
  const placements = layoutCabinet(mod, cabinetId, params, ctx).map(e => applyInstanceToPlacement(e, opts.instance ?? ZERO_POSE));
  const materials = new Map<string, BoardGeometry>();
  for (const placement of placements) {
    const p = panels.find(p => mod.panels[p.panelIndex]!.id === placement.panelId)!;
    const pd = mod.panels[p.panelIndex]!, nt = pd.nativeTransform;
    const dims = { L: p.length, W: p.width, T: p.thickness };
    const frame = canonicalFrameOf(placement, pd.faces?.aFaceSign ?? 1, dims);
    let nativeDims: BoardDimensions;
    try { nativeDims = nativeDimensionsOf(dims, nt); } catch (error) {
      if (error instanceof HoleError) throw new HoleError(error.code, error.message, { ...error.detail, boardId: placement.entityId });
      throw error;
    }
    const index = p.qty === 1 ? 1 : Number(placement.entityId.slice(placement.entityId.lastIndexOf('#') + 1));
    const outline = evalOutline(pd, p, { ...scope, ...(p.qty > 1 ? { PI: index, PN: p.qty } : {}) });
    const errors = validateRings(outline);
    if (errors.length) throw new HoleError('HOLE_OUT_OF_CONTOUR', errors.join('；'), { boardId: placement.entityId, field: 'outline' });
    if (nt) {
      const points = outline.rings.filter(r => r.kind === 'outer').flatMap(r => r.segments.map(s => s.from));
      const bounds = [Math.min(...points.map(p => p[0])), Math.max(...points.map(p => p[0])), Math.min(...points.map(p => p[1])), Math.max(...points.map(p => p[1]))];
      if (bounds.some((v, i) => Math.abs(v - [0, nativeDims.W, 0, nativeDims.L][i]!) > 1e-7)) {
        throw new HoleError('HOLE_PAIR_NOT_TOUCHING', 'nativeTransform 与原生轮廓外包不一致', { boardId: placement.entityId, field: 'nativeTransform' });
      }
    }
    const toWorld = (point: Vec3) => banToWorld(nt ? nativeToCanonical(point, nt) : point, frame);
    const fromWorld = (point: Vec3) => { const canonical = worldToBan(point, frame); return nt ? canonicalToNative(canonical, nt) : canonical; };
    const vectorToWorld = (v: Vec3): Vec3 => canonicalVectorToWorld(nt
      ? [0, 1, 2].map(i => v[0] * nt.xAxis[i]! + v[1] * nt.yAxis[i]! + v[2] * nt.zAxis[i]!) as Vec3 : v, frame);
    const canonicalGrain: Vec3 | null = p.grain === 'free' ? null : p.grain === 'length' ? [0, 1, 0] : [1, 0, 0];
    const grainDirection: Vec3 | null = canonicalGrain && (nt ? [dot(canonicalGrain, nt.xAxis) + 0, dot(canonicalGrain, nt.yAxis) + 0, dot(canonicalGrain, nt.zAxis) + 0] : canonicalGrain);
    materials.set(placement.entityId, { ...nativeDims, boardId: placement.entityId, panel: p, definition: pd, placement,
      frame, ...(nt ? { nativeTransform: nt } : {}), outline, faceEvidence: pd.faceEvidence ?? 'unverified',
      grainDirection, edgebandSource: { frame: 'canonical', values: { ...p.edgeband } },
      toWorld, fromWorld, vectorToWorld, faceNormal: face => vectorToWorld([0, 0, face === 'A' ? 1 : -1]) });
  }
  return materials;
}
function materialContains(point: Pt2, outline: EvaluatedOutline, strict = false): boolean {
  const outer = outline.rings.find(r => r.kind === 'outer');
  return !!outer && pointInRing(point, outer) && (!strict || !pointOnBoundary(point, outer)) &&
    !outline.rings.some(r => r.kind === 'inner' && pointInRing(point, r) && (strict || !pointOnBoundary(point, r)));
}
function pointOnSegment(point: Pt2, a: Pt2, b: Pt2, tol: number): boolean {
  const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
  if (length === 0) return false;
  const projection = ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / length;
  return Math.abs((point[0] - a[0]) * dy - (point[1] - a[1]) * dx) / length <= tol && projection >= -tol && projection <= length + tol;
}
// 用所有轮廓交点切分待检线段，逐小区间采样；不能只验两端/中点漏过内孔。
function segmentInMaterial(a: Pt2, b: Pt2, outline: EvaluatedOutline): boolean {
  const u: Pt2 = [b[0] - a[0], b[1] - a[1]], len2 = u[0] ** 2 + u[1] ** 2;
  if (len2 === 0) return materialContains(a, outline);
  const cuts = [0, 1], cross = (x: Pt2, y: Pt2) => x[0] * y[1] - x[1] * y[0];
  for (const edge of outline.rings.flatMap(r => r.segments)) {
    const v: Pt2 = [edge.to[0] - edge.from[0], edge.to[1] - edge.from[1]], d: Pt2 = [edge.from[0] - a[0], edge.from[1] - a[1]];
    const denominator = cross(u, v);
    if (Math.abs(denominator) > 1e-12) {
      const t = cross(d, v) / denominator, e = cross(d, u) / denominator;
      if (t >= 0 && t <= 1 && e >= 0 && e <= 1) cuts.push(t);
    } else if (Math.abs(cross(d, u)) < 1e-9) {
      for (const p of [edge.from, edge.to]) { const t = ((p[0] - a[0]) * u[0] + (p[1] - a[1]) * u[1]) / len2; if (t > 0 && t < 1) cuts.push(t); }
    }
  }
  cuts.sort((x, y) => x - y);
  const samples = [...cuts, ...cuts.slice(1).map((t, i) => (t + cuts[i]!) / 2)];
  return samples.every(t => materialContains([a[0] + t * u[0], a[1] + t * u[1]], outline));
}
function coarseCylinderFits(hole: TripletHole, board: BoardGeometry, tol: number): boolean {
  const a = board.fromWorld(hole.start), b = board.fromWorld(hole.end), delta = sub(b, a), length = norm(delta);
  if (!Number.isFinite(length) || length <= 0) return false;
  const unit = delta.map(v => v / length), limits = [[0, board.W], [0, board.L], [-board.T, 0]];
  return a.every((v, i) => {
    const radial = hole.diameter / 2 * Math.sqrt(Math.max(0, 1 - unit[i]! ** 2));
    return Number.isFinite(v) && Number.isFinite(b[i]) && Math.min(v, b[i]!) - radial >= limits[i]![0]! - tol && Math.max(v, b[i]!) + radial <= limits[i]![1]! + tol;
  });
}
export interface ContactStation {
  segmentIndex: number; station: number; nativePoint: Vec3; world: Vec3; inwardWorld: Vec3;
}
export interface ValidatedConnectionContact { edge: BoardGeometry; receiver: BoardGeometry; stations: ContactStation[] }
export function connectionScopeOf(mod: CabinetModule, cabinetId: string, ctx: EvalContext,
  materials: ReadonlyMap<string, BoardGeometry>, params: Record<string, number> = {}): Record<string, number> {
  return withFlatDimensions(cabinetScope(mod, params, ctx, cabinetId), mod, [...materials.values()].map(b => b.panel));
}
/** 不依赖五金profile的实体/接缝/站位接触校验；unknown规则也不得掩盖几何失效。 */
export function validateConnectionContact(connection: ConnectionDef, materials: ReadonlyMap<string, BoardGeometry>,
  scope: Record<string, number>, cabinetId: string, tol = 0.005): ValidatedConnectionContact {
  const connectionId = `${cabinetId}/${connection.connectionId}`;
  const fail = (message: string, boardId?: string, field = 'contact'): never => { throw new HoleError('HOLE_PAIR_NOT_TOUCHING', message, { connectionId, ...(boardId === undefined ? {} : { boardId }), field }); };
  if (!Number.isFinite(tol) || tol < 0) fail('接触容差必须为非负有限数', undefined, 'contactTol');
  const select = (selector: { panelId: string; instance: number }, field: string): BoardGeometry => {
    const pd = [...materials.values()].find(b => b.definition.id === selector.panelId)?.definition;
    if (!pd || !Number.isInteger(selector.instance) || selector.instance < 1 || selector.instance > pd.qty) fail('板件/展开实例不存在', undefined, field);
    const id = `${cabinetId}/${selector.panelId}${pd!.qty > 1 ? `#${selector.instance}` : ''}`;
    const board = materials.get(id); if (!board || !board.placement.located) fail('参与连接的板件未定位', id, field);
    return board!;
  };
  const edge = select(connection.edge, 'edge.instance'), receiver = select(connection.receiver, 'receiver.instance');
  if (edge.boardId === receiver.boardId) fail('连接不能把同一实体配对到自身', edge.boardId, 'receiver');
  const c = connection.contact;
  if (![...c.origin, ...c.stationAxis, ...c.inward].every(Number.isFinite) || Math.abs(norm(c.stationAxis) - 1) > 1e-9 ||
    Math.abs(norm(c.inward) - 1) > 1e-9 || Math.abs(dot(c.stationAxis, c.inward)) > 1e-9 ||
    Math.abs(c.stationAxis[2]) > 1e-9 || Math.abs(c.inward[2]) > 1e-9 || Math.abs(c.origin[2] + edge.T / 2) > tol) {
    fail('接缝站位轴/钻向须为板面内单位正交向量，入口须在板厚中面', edge.boardId);
  }
  const prefix = `${connection.edge.panelId}.`;
  if (!connection.edge.surfaceId.startsWith(prefix)) fail('surfaceId 不属于选中的板件', edge.boardId, 'edge.surfaceId');
  let surface = segmentById(edge.outline, connection.edge.surfaceId.slice(prefix.length));
  if (!surface && edge.outline.source === 'default-rect') {
    const aliases: Record<string, string> = { edge_y0: 'S0', edge_x1: 'S1', edge_y1: 'S2', edge_x0: 'S3' };
    surface = segmentById(edge.outline, aliases[connection.edge.surfaceId.slice(prefix.length)] ?? '');
  }
  if (!surface) fail('surfaceId 未指向真实轮廓边段', edge.boardId, 'edge.surfaceId');
  let stations: ReturnType<typeof resolveStations>;
  try { stations = resolveStations(connection.stations, c.segments, scope); } catch (error) {
    if (error instanceof HoleError) throw new HoleError(error.code, error.message, { ...error.detail, connectionId });
    throw error;
  }
  for (const segment of c.segments) {
    const endpoints = [segment.from, segment.to].map(s => add(c.origin, c.stationAxis, s));
    if (endpoints.some(p => !pointOnSegment([p[0], p[1]], surface!.from, surface!.to, tol))) fail('接缝完整区段未落在声明的真实边段上', edge.boardId, 'contact.segments');
    const receiverEnds = endpoints.map(p => receiver.fromWorld(edge.toWorld(p)));
    const receiverFaceZ = connection.receiver.face === 'A' ? 0 : -receiver.T;
    if (receiverEnds.some(p => Math.abs(p[2] - receiverFaceZ) > tol) || !segmentInMaterial([receiverEnds[0]![0], receiverEnds[0]![1]], [receiverEnds[1]![0], receiverEnds[1]![1]], receiver.outline)) {
      fail('声明接缝完整区段未与接收板有效厚面接触', receiver.boardId, 'contact.segments');
    }
    const middle = add(c.origin, c.stationAxis, (segment.from + segment.to) / 2);
    const probe = add(middle, c.inward, Math.min(0.001, (segment.to - segment.from) / 4));
    if (!materialContains([probe[0], probe[1]], edge.outline, true)) fail('inward 未从真实接缝指向板材内部', edge.boardId, 'contact.inward');
  }
  return { edge, receiver, stations: stations.map(station => {
    const nativePoint = add(c.origin, c.stationAxis, station.station), world = edge.toWorld(nativePoint), u = edge.vectorToWorld(c.inward);
    const receiverPoint = receiver.fromWorld(world), normal = receiver.faceNormal(connection.receiver.face), faceZ = connection.receiver.face === 'A' ? 0 : -receiver.T;
    if (Math.abs(receiverPoint[2] - faceZ) > tol || !materialContains([receiverPoint[0], receiverPoint[1]], receiver.outline) || dot(u, normal) < 1 - 1e-6) {
      // 预埋沿 -u 钻入 receiver，所以 edge 的 +u 必须与 receiver 外法向同向。
      fail('相接板未在所选厚面接触，或接触法向/有效材料不一致', receiver.boardId, 'receiver.face');
    }
    return { ...station, nativePoint, world, inwardWorld: u };
  }) };
}

export function expandCabinetConnections(mod: CabinetModule, cabinetId: string, ctx: EvalContext,
  profiles: ReadonlyMap<string, HardwareProfile>, opts: ConnectionOptions = {}): ExpandResult {
  const result: ExpandResult = { holes: [], errors: [], warnings: [] }, tol = opts.contactTol ?? 0.005;
  if (!Number.isFinite(tol) || tol < 0) return { ...result, errors: [new HoleError('HOLE_PAIR_NOT_TOUCHING', '接触容差必须为非负有限数', { field: 'contactTol' })] };
  let materials: Map<string, BoardGeometry>;
  try { materials = buildBoardMaterials(mod, cabinetId, ctx, opts); }
  catch (error) {
    const holeError = error instanceof HoleError ? error : new HoleError('HOLE_OUT_OF_CONTOUR', (error as Error).message, {
      ...(error instanceof EvalError && error.issues[0] ? { boardId: error.issues[0].panelId, field: error.issues[0].field } : { field: 'cabinet' }),
    });
    return { ...result, errors: [holeError] };
  }
  const scope = connectionScopeOf(mod, cabinetId, ctx, materials, opts.params ?? {});
  for (const connection of mod.connections ?? []) {
    const connectionId = `${cabinetId}/${connection.connectionId}`, pending: HoleRecord[] = [];
    try {
      const { edge, receiver, stations } = validateConnectionContact(connection, materials, scope, cabinetId, tol);
      const profile = profiles.get(connection.hardwareProfileId);
      if (!profile || profile.category !== 'cam') throw new HoleError('HOLE_NOT_CONFIGURED', `五金方案未配置：${connection.hardwareProfileId}`, { connectionId, field: 'hardwareProfileId' });
      for (const board of [edge, receiver]) {
        if (!Number.isFinite(profile.applies.thicknessMin) || !Number.isFinite(profile.applies.thicknessMax) || board.T < profile.applies.thicknessMin || board.T > profile.applies.thicknessMax) {
          throw new HoleError('HOLE_NOT_CONFIGURED', '该五金方案不适用于连接板厚', { connectionId, boardId: board.boardId, field: 'applies' });
        }
      }
      const segmentCounts = new Map<number, number>();
      for (const station of stations) {
        const world = station.world, u = station.inwardWorld;
        const triplet = generateCamTriplet(world, u, edge.faceNormal(connection.cupFace), edge.T, profile.machining);
        if (!coarseCylinderFits(triplet.cup, edge, tol) || !coarseCylinderFits(triplet.rod, edge, tol) || !coarseCylinderFits(triplet.receiver, receiver, tol)) {
          throw new HoleError('HOLE_OUT_OF_CONTOUR', '三孔圆柱超出参与板件成品箱体（含接收板深度）', { connectionId, boardId: receiver.boardId, field: 'machining' });
        }
        const i = segmentCounts.get(station.segmentIndex) ?? 0; segmentCounts.set(station.segmentIndex, i + 1);
        const stationId = `${connectionId}#s${station.segmentIndex}#${i}`;
        for (const role of ['cup', 'rod', 'receiver'] as const) {
          const hole = triplet[role], board = role === 'receiver' ? receiver : edge, kind = role === 'rod' ? 'HoleH' : 'HoleV';
          const nativeStart = board.fromWorld(hole.start), nativeEnd = board.fromWorld(hole.end);
          const referenceFace = role === 'receiver' ? connection.receiver.face : connection.cupFace;
          let nativeFace: NonNullable<HoleRecord['nativeFace']> = referenceFace;
          if (kind === 'HoleH') {
            const delta = sub(nativeEnd, nativeStart), length = norm(delta), v = delta.map(n => n / length);
            if (Math.abs(v[2]!) <= 1e-9 && Math.abs(v[1]!) <= 1e-9 && Math.abs(Math.abs(v[0]!) - 1) <= 1e-9) nativeFace = v[0]! > 0 ? 'L' : 'R';
            else if (Math.abs(v[2]!) <= 1e-9 && Math.abs(v[0]!) <= 1e-9 && Math.abs(Math.abs(v[1]!) - 1) <= 1e-9) nativeFace = v[1]! > 0 ? 'D' : 'U';
            else throw new HoleError('HOLE_NOT_CONFIGURED', '原生边孔加工面仅支持已核实的LRDU轴向，斜向不能猜面', { connectionId, boardId: board.boardId, field: 'nativeFace' });
          }
          pending.push({ holeId: `${stationId}/${role}`, boardId: board.boardId, connectionId, stationId, role,
            kind, type: kind, face: referenceFace, nativeFace, edgeSurfaceId: connection.edge.surfaceId, faceEvidence: board.faceEvidence,
            diameter: hole.diameter, depth: norm(sub(hole.end, hole.start)), start: nativeStart, end: nativeEnd, repeat: 1,
            provenance: { hardwareProfileId: connection.hardwareProfileId, ruleId: opts.ruleIdMap?.get(connection.connectionId) ?? 'cam_triplet' } });
        }
        const integrityErrors = checkCamTripletRecords(pending, { connectionId, stationId, edge, receiver,
          cupFace: connection.cupFace, receiverFace: connection.receiver.face, triplet,
          hardwareProfileId: connection.hardwareProfileId, edgeSurfaceId: connection.edge.surfaceId });
        if (integrityErrors.length) throw integrityErrors[0]!;
      }
      result.holes.push(...pending);
      for (const board of [edge, receiver]) if (board.faceEvidence === 'unverified' && !result.warnings.some(w => w.detail.boardId === board.boardId)) {
        result.warnings.push(new HoleError('HOLE_FACE_UNVERIFIED', '板件加工面证据未验证', { connectionId, boardId: board.boardId, field: 'faceEvidence' }));
      }
    } catch (error) {
      result.errors.push(error instanceof HoleError
        ? new HoleError(error.code, error.message, { ...error.detail, connectionId })
        : new HoleError('HOLE_PAIR_NOT_TOUCHING', (error as Error).message, { connectionId, field: 'connection' }));
    }
  }
  return result;
}
