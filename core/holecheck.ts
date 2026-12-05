import type { HoleRecord } from './connections';
import type { Vec3 } from './pose';
import { HoleError } from './hole-errors';
import { pointInRing, pointOnBoundary, validateRings, type EvaluatedOutline, type Pt2 } from './outline';

export interface BoardMaterial { boardId: string; L: number; W: number; T: number; outline: EvaluatedOutline }
const EPS = 1e-7;
interface Cylinder { axis: 0 | 1 | 2; lo: number; hi: number; center: Vec3; radius: number }
const finiteVec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const bad = (h: HoleRecord, field: string, message: string): HoleError => new HoleError('HOLE_OUT_OF_CONTOUR',
  `${h.holeId}: ${message}`, { boardId: h.boardId, boardIds: [h.boardId], holeIds: [h.holeId], connectionId: h.connectionId, connectionIds: [h.connectionId], field });
function cylinderOf(h: HoleRecord): Cylinder {
  const tip = (h as HoleRecord & { tip?: string }).tip;
  if (tip !== undefined && tip !== 'flat') throw bad(h, 'tip', 'M3仅校验平头圆柱，未知或其他刀尖未支持');
  if (!finiteVec(h.start) || !finiteVec(h.end) || !Number.isFinite(h.diameter) || h.diameter <= 0 ||
      !Number.isFinite(h.depth) || h.depth <= 0) throw bad(h, 'geometry', '孔起终点须有限，孔径和深度须为正有限数');
  const delta = h.end.map((v, i) => v - h.start[i]!) as Vec3;
  const length = Math.hypot(...delta);
  if (!Number.isFinite(length) || length <= EPS || Math.abs(length - h.depth) > EPS)
    throw bad(h, 'depth', '孔深须与有限非零轴段长度一致');
  const axes = delta.map((v, i) => Math.abs(v) > EPS ? i : -1).filter(i => i !== -1);
  if (axes.length !== 1) throw bad(h, 'axis', 'M3仅支持轴对齐平头圆柱；斜钻未支持，不可假通过');
  const axis = axes[0] as 0 | 1 | 2;
  if ((h.kind === 'HoleV' && axis !== 2) || (h.kind === 'HoleH' && axis === 2))
    throw bad(h, 'axis', '面孔必须沿Z，边孔必须沿原生X/Y');
  if (h.kind !== 'HoleV' && h.kind !== 'HoleH') throw bad(h, 'kind', '不支持的孔型');
  if (h.face !== 'A' && h.face !== 'B') throw bad(h, 'face', '加工面必须显式为A或B');
  return { axis, lo: Math.min(h.start[axis], h.end[axis]), hi: Math.max(h.start[axis], h.end[axis]),
    center: [...h.start], radius: h.diameter / 2 };
}
const strictInRing = (p: Pt2, r: EvaluatedOutline['rings'][number]) => pointInRing(p, r) && !pointOnBoundary(p, r);
function materialClosure(p: Pt2, outline: EvaluatedOutline): boolean {
  const outer = outline.rings.find(r => r.kind === 'outer');
  return !!outer && pointInRing(p, outer) && !outline.rings.some(r => r.kind === 'inner' && strictInRing(p, r));
}
function distanceToSegment(p: Pt2, a: Pt2, b: Pt2): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
  if (len === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const ux = dx / len, uy = dy / len;
  const t = Math.max(0, Math.min(len, (p[0] - a[0]) * ux + (p[1] - a[1]) * uy));
  return Math.hypot(p[0] - a[0] - ux * t, p[1] - a[1] - uy * t);
}
function diskFits(p: Pt2, radius: number, outline: EvaluatedOutline): boolean {
  return materialClosure(p, outline) && outline.rings.every(r => r.segments.every(s =>
    distanceToSegment(p, s.from, s.to) >= radius - EPS));
}
interface Rect { xmin: number; xmax: number; ymin: number; ymax: number }
// 精确裁剪线段与开矩形：只贴边不算穿入；细缺口/完整落在矩形内的小内环均能检出。
function segmentEntersRectangle(a: Pt2, b: Pt2, r: Rect): boolean {
  const min = [r.xmin, r.ymin], max = [r.xmax, r.ymax];
  let from = 0, to = 1;
  for (let i = 0; i < 2; i++) {
    const delta = b[i]! - a[i]!;
    if (Math.abs(delta) <= EPS) {
      if (a[i]! <= min[i]! + EPS || a[i]! >= max[i]! - EPS) return false;
      continue;
    }
    let p = (min[i]! - a[i]!) / delta, q = (max[i]! - a[i]!) / delta;
    if (p > q) [p, q] = [q, p];
    from = Math.max(from, p); to = Math.min(to, q);
    if (from > to) return false;
  }
  const t = (from + to) / 2;
  const p: Pt2 = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  return p[0] > r.xmin + EPS && p[0] < r.xmax - EPS && p[1] > r.ymin + EPS && p[1] < r.ymax - EPS;
}
function rectFits(r: Rect, outline: EvaluatedOutline): boolean {
  const corners: Pt2[] = [[r.xmin, r.ymin], [r.xmax, r.ymin], [r.xmax, r.ymax], [r.xmin, r.ymax]];
  return corners.every(p => materialClosure(p, outline)) &&
    !outline.rings.some(ring => ring.segments.some(s => segmentEntersRectangle(s.from, s.to, r)));
}
function validEntry(h: HoleRecord, c: Cylinder, b: BoardMaterial): boolean {
  const p: Pt2 = [h.start[0], h.start[1]];
  const boundaries = b.outline.rings.flatMap(r => r.segments).filter(s => distanceToSegment(p, s.from, s.to) <= EPS);
  if (!boundaries.length) return false;
  // 必须从同一条几何直边的法向进入；共线细分段允许，拐角/斜边不可冒充合法钻入口。
  if (boundaries.some(s => Math.abs(s.to[c.axis === 0 ? 0 : 1] - s.from[c.axis === 0 ? 0 : 1]) > EPS)) return false;
  const direction = Math.sign(h.end[c.axis] - h.start[c.axis]);
  const q = [...p] as Pt2;
  q[c.axis as 0 | 1] += direction * Math.min(h.depth / 2, 0.001);
  const outer = b.outline.rings.find(r => r.kind === 'outer')!;
  return strictInRing(q, outer) && !b.outline.rings.some(r => r.kind === 'inner' && pointInRing(q, r));
}

export function validateHoleAgainstBoard(h: HoleRecord, b: BoardMaterial): HoleError[] {
  if (b.boardId !== h.boardId || ![b.L, b.W, b.T].every(v => Number.isFinite(v) && v > 0))
    return [bad(h, 'board', '缺少匹配的有效板材料尺寸')];
  const ringErrors = validateRings(b.outline);
  if (ringErrors.length) return [bad(h, 'outline', `板轮廓非法：${ringErrors.join('；')}`)];
  if (b.outline.rings.some(r => r.segments.some(s => [s.from, s.to].some(p =>
    p[0] < -EPS || p[0] > b.W + EPS || p[1] < -EPS || p[1] > b.L + EPS))))
    return [bad(h, 'outline', '板轮廓超出声明的原生长宽外包')];
  if (h.kind === 'SlotL') return []; // 非贯穿槽明确未检查，汇总始终标grooveCollision:notChecked。
  let c: Cylinder;
  try { c = cylinderOf(h); } catch (e) { return [e as HoleError]; }
  const problems: HoleError[] = [];
  if (c.axis === 2) {
    const startZ = h.face === 'A' ? 0 : -b.T;
    const direction = h.face === 'A' ? -1 : 1;
    if (Math.abs(h.start[2] - startZ) > EPS || (h.end[2] - h.start[2]) * direction <= 0)
      problems.push(bad(h, 'face', '面孔起点/方向与声明加工面不一致'));
    if (c.lo < -b.T - EPS || c.hi > EPS) problems.push(bad(h, 'depth', '面孔轴段超出板厚'));
    if (!diskFits([h.start[0], h.start[1]], c.radius, b.outline))
      problems.push(bad(h, 'outline', '完整面孔圆盘越入缺口、内环或外边界'));
  } else {
    if (h.start[2] - c.radius < -b.T - EPS || h.start[2] + c.radius > EPS)
      problems.push(bad(h, 'depth', '边孔圆柱半径范围超出板厚'));
    const r: Rect = c.axis === 0
      ? { xmin: c.lo, xmax: c.hi, ymin: h.start[1] - c.radius, ymax: h.start[1] + c.radius }
      : { ymin: c.lo, ymax: c.hi, xmin: h.start[0] - c.radius, xmax: h.start[0] + c.radius };
    if (!validEntry(h, c, b)) problems.push(bad(h, 'entry', '边孔须从唯一真实直边法向钻入材料'));
    if (!rectFits(r, b.outline)) problems.push(bad(h, 'outline', '边孔完整平头圆柱投影越出材料或穿入内环'));
  }
  return problems;
}
const intervalDistance = (x: number, lo: number, hi: number) => Math.max(lo - x, 0, x - hi);
function designedCupRod(a: HoleRecord, b: HoleRecord, ca: Cylinder, cb: Cylinder, tol: number): boolean {
  if (!a.stationId || a.stationId !== b.stationId || a.connectionId !== b.connectionId) return false;
  const cup = a.role === 'cup' && b.role === 'rod' ? a : b.role === 'cup' && a.role === 'rod' ? b : undefined;
  const rod = cup === a ? b : a;
  if (!cup || cup.kind !== 'HoleV' || rod.kind !== 'HoleH' || cup.face !== rod.face || cup.diameter < rod.diameter) return false;
  const cc = cup === a ? ca : cb;
  return Math.abs(cup.start[0] - rod.end[0]) <= tol && Math.abs(cup.start[1] - rod.end[1]) <= tol &&
    rod.start[2] > cc.lo + tol && rod.start[2] < cc.hi - tol;
}
/** 精确轴对齐有限圆柱相交。平行=轴区间×两圆盘；正交=剩余轴上两个可行截面区间交集。 */
export function holePairConflict(a: HoleRecord, b: HoleRecord, tol = EPS): boolean {
  if (!Number.isFinite(tol) || tol < 0) throw bad(a, 'tol', '碰撞容差须为非负有限数');
  if (a.boardId !== b.boardId || a.kind === 'SlotL' || b.kind === 'SlotL') return false;
  const ca = cylinderOf(a), cb = cylinderOf(b);
  if (designedCupRod(a, b, ca, cb, tol)) return false;
  if (ca.axis === cb.axis) {
    if (Math.min(ca.hi, cb.hi) - Math.max(ca.lo, cb.lo) <= tol) return false;
    const other = [0, 1, 2].filter(i => i !== ca.axis);
    return Math.hypot(...other.map(i => ca.center[i]! - cb.center[i]!)) < ca.radius + cb.radius - tol;
  }
  const i = ca.axis, j = cb.axis, k = [0, 1, 2].find(n => n !== i && n !== j)!;
  const da = intervalDistance(ca.center[j], cb.lo, cb.hi), db = intervalDistance(cb.center[i], ca.lo, ca.hi);
  const ra = ca.radius - tol, rb = cb.radius - tol;
  if (ra <= 0 || rb <= 0 || da >= ra || db >= rb) return false;
  const ha = ra * Math.sqrt(Math.max(0, 1 - (da / ra) ** 2)), hb = rb * Math.sqrt(Math.max(0, 1 - (db / rb) ** 2));
  return Math.min(ca.center[k]! + ha, cb.center[k]! + hb) - Math.max(ca.center[k]! - ha, cb.center[k]! - hb) > tol;
}
function sameHole(a: HoleRecord, b: HoleRecord): boolean {
  return a.kind === b.kind && a.face === b.face && Math.abs(a.diameter - b.diameter) <= EPS &&
    a.start.every((v, i) => Math.abs(v - b.start[i]!) <= EPS) && a.end.every((v, i) => Math.abs(v - b.end[i]!) <= EPS);
}
export function checkCabinetHoles(holes: HoleRecord[], boards: Map<string, BoardMaterial>): {
  errors: HoleError[]; warnings: HoleError[]; grooveCollision: 'notChecked';
} {
  const errors: HoleError[] = [], warnings: HoleError[] = [], valid: HoleRecord[] = [];
  const seen = new Set<string>(), warned = new Set<string>();
  for (const h of holes) {
    if (seen.has(h.holeId)) errors.push(new HoleError('HOLE_AMBIGUOUS_PAIR', `重复holeId ${h.holeId}`, { boardId: h.boardId, boardIds: [h.boardId], holeIds: [h.holeId], connectionId: h.connectionId, connectionIds: [h.connectionId], field: 'holeId' }));
    seen.add(h.holeId);
    const b = boards.get(h.boardId);
    if (!b) { errors.push(bad(h, 'boardId', '孔引用的材料板不存在')); continue; }
    const invalid = validateHoleAgainstBoard(h, b);
    errors.push(...invalid);
    if (!invalid.length && h.kind !== 'SlotL') valid.push(h);
    if (h.faceEvidence !== 'verified' && !warned.has(h.boardId)) {
      warnings.push(new HoleError('HOLE_FACE_UNVERIFIED', '孔的加工面证据未验证', { boardId: h.boardId, field: 'faceEvidence' }));
      warned.add(h.boardId);
    }
  }
  for (let i = 0; i < valid.length; i++) for (let j = i + 1; j < valid.length; j++) {
    const a = valid[i]!, b = valid[j]!;
    if (a.boardId !== b.boardId) continue;
    const detail = { boardId: a.boardId, boardIds: [a.boardId], holeIds: [a.holeId, b.holeId],
      connectionId: a.connectionId, connectionIds: [...new Set([a.connectionId, b.connectionId])], field: 'holes' };
    if (sameHole(a, b)) errors.push(new HoleError('HOLE_AMBIGUOUS_PAIR', `同一接口孔被重复声明：${a.holeId} / ${b.holeId}`, detail));
    if (holePairConflict(a, b)) errors.push(new HoleError('HOLE_COLLISION', `孔体真实互穿：${a.holeId} / ${b.holeId}`, detail));
  }
  return { errors, warnings, grooveCollision: 'notChecked' };
}
