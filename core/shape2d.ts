// M4-A4（检测层，不进生产链路）：两个简单多边形是否有面积重叠。
// 口径：贴边/共线接触不算重叠；端点落在对方边内部且非共线（T 型）算重叠；包含关系算重叠。
// 为什么不用「边相交 + 质心在内」的简化版：矩形错位 1mm 时既无真交叉、质心也不在对方内，
// 会漏判——漏判的代价是撞板。见 plans/2026-10-17-m4-geometry-fidelity.md §A4。
export type Pt = [number, number];
export type Ring = Pt[];
const EPS = 1e-9;
const cross = (o: Pt, a: Pt, b: Pt): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const samePt = (p: Pt, q: Pt): boolean => Math.abs(p[0] - q[0]) <= EPS && Math.abs(p[1] - q[1]) <= EPS;
const edges = (r: Ring): [Pt, Pt][] => r.map((p, i) => [p, r[(i + 1) % r.length]!]);
const inBox = (a: Pt, b: Pt, p: Pt): boolean =>
  Math.min(a[0], b[0]) - EPS <= p[0] && p[0] <= Math.max(a[0], b[0]) + EPS &&
  Math.min(a[1], b[1]) - EPS <= p[1] && p[1] <= Math.max(a[1], b[1]) + EPS;
const onSegment = (p: Pt, a: Pt, b: Pt): boolean => Math.abs(cross(a, b, p)) <= EPS && inBox(a, b, p);
const strictlyOn = (p: Pt, a: Pt, b: Pt): boolean =>
  onSegment(p, a, b) && !samePt(p, a) && !samePt(p, b) && inBox(a, b, p);
function transversal(a1: Pt, a2: Pt, b1: Pt, b2: Pt): boolean {
  const d1 = cross(b1, b2, a1), d2 = cross(b1, b2, a2), d3 = cross(a1, a2, b1), d4 = cross(a1, a2, b2);
  if (((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
      ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))) return true;
  if (Math.abs(d1) <= EPS && Math.abs(d2) <= EPS) return false;
  return strictlyOn(a1, b1, b2) || strictlyOn(a2, b1, b2) ||
         strictlyOn(b1, a1, a2) || strictlyOn(b2, a1, a2);
}
function pointInRing(p: Pt, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a[1] > p[1]) !== (b[1] > p[1]) &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}
const onBoundary = (p: Pt, ring: Ring): boolean => edges(ring).some(([a, b]) => onSegment(p, a, b));
const insideStrict = (p: Pt, ring: Ring): boolean => pointInRing(p, ring) && !onBoundary(p, ring);
const centroid = (r: Ring): Pt => [
  r.reduce((s, p) => s + p[0], 0) / r.length,
  r.reduce((s, p) => s + p[1], 0) / r.length,
];
/** 有面积重叠 → true；贴边、共线接触、仅点接触 → false。 */
export function ringsOverlap(a: Ring, b: Ring): boolean {
  for (const [a1, a2] of edges(a)) for (const [b1, b2] of edges(b)) if (transversal(a1, a2, b1, b2)) return true;
  if (a.some(p => insideStrict(p, b)) || b.some(p => insideStrict(p, a))) return true;
  return insideStrict(centroid(a), b) || insideStrict(centroid(b), a);
}
export function ringsOverlapAt(a: Ring, b: Ring, offset: Pt): boolean {
  return ringsOverlap(a, b.map(([x, y]) => [x + offset[0], y + offset[1]] as Pt));
}
