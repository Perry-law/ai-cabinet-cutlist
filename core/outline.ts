import { evaluate, FormulaError } from './formula';
import { EvalError, type Panel, type PanelIssue } from './cabinet';
import type { CabinetModule, PanelDef } from './module';
import { nativeDimensionsOf, type BoardDimensions } from './board-frame';
import { HoleError } from './hole-errors';
import { expandedBoardIds } from './panel-instances';

export type Pt2 = [number, number];
export interface EvaluatedLineSegment { segmentId: string; type: 'line'; from: Pt2; to: Pt2 }
export interface EvaluatedArcSegment { segmentId: string; type: 'arc'; from: Pt2; to: Pt2;
  center: Pt2; radius: number; direction: 'cw' | 'ccw' }
export type EvaluatedSegment = EvaluatedLineSegment | EvaluatedArcSegment;
export interface EvaluatedRing { ringId: string; kind: 'outer' | 'inner'; segments: EvaluatedSegment[] }
export interface EvaluatedOutline { rings: EvaluatedRing[]; source: 'explicit' | 'default-rect' }
const EPS = 1e-9;
const finite = (p: Pt2) => p.every(Number.isFinite);
const close = (a: Pt2, b: Pt2) => Math.abs(a[0] - b[0]) <= EPS && Math.abs(a[1] - b[1]) <= EPS;
const cross = (a: Pt2, b: Pt2, p: Pt2) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
function onSegment(p: Pt2, a: Pt2, b: Pt2): boolean {
  if (!finite(p) || !finite(a) || !finite(b)) return false;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len <= EPS) return close(p, a);
  return Math.abs(cross(a, b, p)) <= EPS * len &&
    p[0] >= Math.min(a[0], b[0]) - EPS && p[0] <= Math.max(a[0], b[0]) + EPS &&
    p[1] >= Math.min(a[1], b[1]) - EPS && p[1] <= Math.max(a[1], b[1]) + EPS;
}
function lineIntersects(a: EvaluatedLineSegment, b: EvaluatedLineSegment): boolean {
  if (onSegment(a.from, b.from, b.to) || onSegment(a.to, b.from, b.to) ||
      onSegment(b.from, a.from, a.to) || onSegment(b.to, a.from, a.to)) return true;
  const c1 = cross(a.from, a.to, b.from), c2 = cross(a.from, a.to, b.to);
  const c3 = cross(b.from, b.to, a.from), c4 = cross(b.from, b.to, a.to);
  return ((c1 < 0 && c2 > 0) || (c1 > 0 && c2 < 0)) &&
    ((c3 < 0 && c4 > 0) || (c3 > 0 && c4 < 0));
}
// 圆弧精确角度工具：原生 center/radius/direction 直接参与计算，不从显示点列反推。
const norm = (a: number) => (a % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
const ARC_TOL = 1e-6;
export function arcSweep(s: EvaluatedArcSegment): number {
  const a0 = Math.atan2(s.from[1] - s.center[1], s.from[0] - s.center[0]);
  const a1 = Math.atan2(s.to[1] - s.center[1], s.to[0] - s.center[0]);
  return norm(s.direction === 'ccw' ? a1 - a0 : a0 - a1);
}
export function pointOnArc(p: Pt2, s: EvaluatedArcSegment): boolean {
  if (Math.abs(Math.hypot(p[0] - s.center[0], p[1] - s.center[1]) - s.radius) > 1e-7) return false;
  const a0 = Math.atan2(s.from[1] - s.center[1], s.from[0] - s.center[0]);
  const a = Math.atan2(p[1] - s.center[1], p[0] - s.center[0]);
  return norm(s.direction === 'ccw' ? a - a0 : a0 - a) <= arcSweep(s) + 1e-7;
}
// 点是否在段曲线上（line 或 arc），用于邻接/自交判定。
function pointOnCurve(p: Pt2, s: EvaluatedSegment): boolean {
  return s.type === 'arc' ? pointOnArc(p, s) : onSegment(p, s.from, s.to);
}
// 弧在点 p 处的切向量（未归一，指向行进方向）。
function arcTangentAt(s: EvaluatedArcSegment, p: Pt2): Pt2 {
  return s.direction === 'ccw'
    ? [-(p[1] - s.center[1]), p[0] - s.center[0]]
    : [p[1] - s.center[1], -(p[0] - s.center[0])];
}
// 段起点进入方向 / 终点离开方向（未归一）。
function segDirIn(s: EvaluatedSegment): Pt2 {
  return s.type === 'arc' ? arcTangentAt(s, s.from) : [s.to[0] - s.from[0], s.to[1] - s.from[1]];
}
function segDirOut(s: EvaluatedSegment): Pt2 {
  return s.type === 'arc' ? arcTangentAt(s, s.to) : [s.to[0] - s.from[0], s.to[1] - s.from[1]];
}
// 两圆候选交点（圆心距退化时返回 null，由调用方另行判断）。
function circleCircle(c1: Pt2, r1: number, c2: Pt2, r2: number): Pt2[] {
  const dx = c2[0] - c1[0], dy = c2[1] - c1[1];
  const d = Math.hypot(dx, dy);
  if (d <= 1e-12) return [];
  if (d > r1 + r2 + ARC_TOL || d < Math.abs(r1 - r2) - ARC_TOL) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const h2 = r1 * r1 - a * a;
  if (h2 < -ARC_TOL * Math.max(1, r1)) return [];
  const mx = c1[0] + a * dx / d, my = c1[1] + a * dy / d;
  const h = Math.sqrt(Math.max(0, h2));
  if (h <= 1e-12) return [[mx, my]];
  return [[mx - h * dy / d, my + h * dx / d], [mx + h * dy / d, my - h * dx / d]];
}
// 直线与圆候选交点参数 t（点 = from + t·dir）。
function lineCircleT(s: EvaluatedLineSegment, c: Pt2, r: number): number[] {
  const dx = s.to[0] - s.from[0], dy = s.to[1] - s.from[1];
  const a = dx * dx + dy * dy;
  if (a <= EPS * EPS) return [];
  const fx = s.from[0] - c[0], fy = s.from[1] - c[1];
  const b = 2 * (fx * dx + fy * dy), cq = fx * fx + fy * fy - r * r;
  const disc = b * b - 4 * a * cq;
  if (disc < -ARC_TOL * a) return [];
  const sq = Math.sqrt(Math.max(0, disc));
  return [(-b - sq) / (2 * a), (-b + sq) / (2 * a)];
}
// 任意两类段是否相交/接触（含端点接触，与旧 line×line 语义一致）。
export function curvesIntersect(a: EvaluatedSegment, b: EvaluatedSegment): boolean {
  if (a.type === 'line' && b.type === 'line') return lineIntersects(a, b);
  if (a.type === 'arc' && b.type === 'arc') {
    if (pointOnArc(a.from, b) || pointOnArc(a.to, b) || pointOnArc(b.from, a) || pointOnArc(b.to, a)) return true;
    if (Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) <= 1e-12)
      return Math.abs(a.radius - b.radius) <= ARC_TOL; // 同心圆：等半径视为重合
    return circleCircle(a.center, a.radius, b.center, b.radius)
      .some(p => pointOnArc(p, a) && pointOnArc(p, b));
  }
  const [l, arc] = a.type === 'line' ? [a, b as EvaluatedArcSegment] : [b as EvaluatedLineSegment, a as EvaluatedArcSegment];
  if (onSegment(arc.from, l.from, l.to) || onSegment(arc.to, l.from, l.to) ||
      pointOnArc(l.from, arc) || pointOnArc(l.to, arc)) return true;
  return lineCircleT(l, arc.center, arc.radius).some(t =>
    t >= -ARC_TOL && t <= 1 + ARC_TOL &&
    pointOnArc([l.from[0] + t * (l.to[0] - l.from[0]), l.from[1] + t * (l.to[1] - l.from[1])], arc));
}
// 含圆弧的环的精确 2×有向面积（闭合曲线；line 退化为 shoelace，与旧值一致）。
export function ringArea2(r: EvaluatedRing): number {
  let sum = 0;
  for (const s of r.segments) {
    if (s.type === 'line') { sum += s.from[0] * s.to[1] - s.to[0] * s.from[1]; continue; }
    const t0 = Math.atan2(s.from[1] - s.center[1], s.from[0] - s.center[0]);
    const t1 = t0 + (s.direction === 'ccw' ? arcSweep(s) : -arcSweep(s));
    const [cx, cy] = s.center, rad = s.radius;
    sum += rad * rad * (t1 - t0) + rad * cx * (Math.sin(t1) - Math.sin(t0)) - rad * cy * (Math.cos(t1) - Math.cos(t0));
  }
  return sum;
}

export function defaultRectOutline(L: number, W: number): EvaluatedOutline {
  if (![L, W].every(v => Number.isFinite(v) && v > 0))
    throw new EvalError([{ panelId: '', field: 'outline', message: '矩形轮廓尺寸非正或非有限' }]);
  return { source: 'default-rect', rings: [{ ringId: 'R0', kind: 'outer', segments: [
    { segmentId: 'S0', type: 'line', from: [0, 0], to: [W, 0] },
    { segmentId: 'S1', type: 'line', from: [W, 0], to: [W, L] },
    { segmentId: 'S2', type: 'line', from: [W, L], to: [0, L] },
    { segmentId: 'S3', type: 'line', from: [0, L], to: [0, 0] },
  ] }] };
}

type OutlinePanel = Pick<Panel, 'length' | 'width' | 'panelId' | 'panelIndex'> & Partial<Pick<Panel, 'thickness' | 'qty'>>;
// PI由实际实例调用方传入；不默认第1件。PN来自板件真实qty，PL/PW/PT不能被外层scope覆盖。
export function evalOutline(pd: PanelDef, p: OutlinePanel, scope: Record<string, number>): EvaluatedOutline {
  const issues: PanelIssue[] = [];
  const field = `panels.${p.panelIndex}.outline`;
  const issue = (message: string) => issues.push({ panelId: p.panelId, field, message });
  if (![p.length, p.width].every(v => Number.isFinite(v) && v > 0)) {
    issue('轮廓尺寸非正或非有限'); throw new EvalError(issues);
  }
  let T: number;
  try {
    T = p.thickness ?? evaluate(pd.thickness, scope);
    if (!Number.isFinite(T) || T <= 0) throw new Error('板厚非正或非有限');
  } catch (e) { issue(String(e)); throw new EvalError(issues); }
  let native: BoardDimensions;
  try { native = nativeDimensionsOf({ L: p.length, W: p.width, T }, pd.nativeTransform); }
  catch (e) {
    throw new EvalError([{ panelId: p.panelId, field: `panels.${p.panelIndex}.nativeTransform`,
      message: e instanceof HoleError ? `${e.code}: ${e.message}` : String(e) }]);
  }
  if (!pd.outline) return defaultRectOutline(native.L, native.W);
  const env = { ...scope, PL: p.length, PW: p.width, PT: T,
    [`${pd.id}.PL`]: p.length, [`${pd.id}.PH`]: p.length,
    [`${pd.id}.PW`]: p.width, [`${pd.id}.PT`]: T,
    ...(pd.qty > 1 ? { PN: pd.qty } : {}) };
  const ev = (v: number | string): number => {
    try {
      const n = typeof v === 'number' ? v : evaluate(v, env);
      if (!Number.isFinite(n)) throw new Error(`非有限轮廓坐标 ${n}`);
      return n;
    } catch (e) {
      issue(e instanceof FormulaError ? `${e.code}: ${e.message}` : String(e));
      return NaN;
    }
  };
  const rings: EvaluatedRing[] = pd.outline.rings.map(r => ({ ringId: r.ringId, kind: r.kind,
    segments: r.segments.map(s => {
      const from: Pt2 = [ev(s.from[0]), ev(s.from[1])], to: Pt2 = [ev(s.to[0]), ev(s.to[1])];
      for (const pt of [from, to]) if (finite(pt) &&
        (pt[0] < -EPS || pt[0] > native.W + EPS || pt[1] < -EPS || pt[1] > native.L + EPS))
        issue(`轮廓点 (${pt.join(',')}) 超出板件原生外包 ${native.W}×${native.L}`);
      if (s.type === 'arc') {
        // 绕过 schema 的裸 arc（缺原生几何）不当作 line 静默消费，保持 HOLE_UNSUPPORTED_ARC 拒收。
        if (s.center === undefined || s.radius === undefined || s.direction === undefined)
          issue(`HOLE_UNSUPPORTED_ARC: 圆弧段 ${s.segmentId} 缺少原生几何 center/radius/direction`);
        const center: Pt2 = s.center ? [ev(s.center[0]), ev(s.center[1])] : [NaN, NaN];
        const radius = s.radius === undefined ? NaN : ev(s.radius);
        return { segmentId: s.segmentId, type: 'arc' as const, from, to, center, radius,
          direction: s.direction ?? 'ccw' as const };
      }
      return { segmentId: s.segmentId, type: 'line' as const, from, to };
    }),
  }));
  if (issues.length) throw new EvalError(issues);
  return { rings, source: 'explicit' };
}

// 包含边界；需要严格内含的调用者必须同时排除 pointOnBoundary。
export function pointOnBoundary(pt: Pt2, ring: EvaluatedRing): boolean {
  return ring.segments.some(s => pointOnCurve(pt, s));
}
// 水平射线（y = 常量，向 +x）与圆弧的有效计数交点 x 坐标；候选点由圆方程解出，再以 pointOnArc 过滤。
// 半开约定与 line 的 (y1>y)!==(y2>y) 一致：落在弧端点（line↔arc 公共顶点）上的交点，
// 仅当弧的另一端严格在扫描线上方时才由本弧报出；内部交点（含切点双根）照常成对报出，
// 保证每个几何顶点在相邻两段间总共只计一次，切向接触计 0 或 2 次（偶数，不改变奇偶）。
function rayArcIntersections(y: number, s: EvaluatedArcSegment): number[] {
  const dy = y - s.center[1];
  const d2 = s.radius * s.radius - dy * dy;
  if (d2 < -1e-9) return [];
  const dx = Math.sqrt(Math.max(0, d2));
  const xs: number[] = [];
  for (const x of [s.center[0] - dx, s.center[0] + dx]) {
    const p: Pt2 = [x, y];
    if (!pointOnArc(p, s)) continue;
    const atFrom = close(p, s.from), atTo = close(p, s.to);
    if (atFrom || atTo) {
      const other = atFrom && !atTo ? s.to : atTo && !atFrom ? s.from : null;
      if (other !== null && other[1] > y) xs.push(x);
    } else xs.push(x);
  }
  return xs;
}
export function pointInRing([x, y]: Pt2, ring: EvaluatedRing): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (pointOnBoundary([x, y], ring)) return true;
  let inside = false;
  for (const s of ring.segments) {
    if (s.type === 'line') {
      const [x1, y1] = s.from, [x2, y2] = s.to;
      if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) inside = !inside;
    } else {
      for (const xi of rayArcIntersections(y, s)) if (xi > x) inside = !inside;
    }
  }
  return inside;
}
// 仅用于 UI 显示的弧段折线采样；生产函数不得调用，原生参数不得被点列替代。
export function sampleArc(s: EvaluatedArcSegment, maxChordErrorMm = 0.05): Pt2[] {
  const sweep = arcSweep(s);
  const ratio = 1 - maxChordErrorMm / s.radius;
  const step = 2 * Math.acos(Math.min(1, Math.max(-1, ratio)));
  const n = (!Number.isFinite(step) || step <= 0) ? 2 : Math.max(2, Math.ceil(sweep / step) + 1);
  const t0 = Math.atan2(s.from[1] - s.center[1], s.from[0] - s.center[0]);
  const sign = s.direction === 'ccw' ? 1 : -1;
  const pts: Pt2[] = [];
  for (let i = 0; i < n; i++) {
    const t = t0 + sign * sweep * i / (n - 1);
    pts.push([s.center[0] + s.radius * Math.cos(t), s.center[1] + s.radius * Math.sin(t)]);
  }
  pts[0] = s.from; pts[pts.length - 1] = s.to;
  return pts;
}

export function containsArc(outline: EvaluatedOutline): boolean {
  return outline.rings.some(r => r.segments.some(segment => segment.type === 'arc'));
}

export function validateRings(out: EvaluatedOutline): string[] {
  const errors: string[] = [];
  const ids = new Set<string>(), segmentIds = new Set<string>();
  const usable = new Set<EvaluatedRing>();
  const outers = out.rings.filter(r => r.kind === 'outer');
  if (outers.length !== 1) errors.push('轮廓必须恰好包含一个外环');
  for (const r of out.rings) {
    if (!r.ringId || ids.has(r.ringId)) errors.push(`环ID为空或重复：${r.ringId}`);
    ids.add(r.ringId);
    if (r.segments.length < 3) { errors.push(`环 ${r.ringId} 少于三段`); continue; }
    if (r.kind === 'inner' && r.segments.some(s => s.type === 'arc'))
      errors.push(`环 ${r.ringId} 含内环圆弧：当前内环仅支持直线段`);
    let validNumbers = true;
    for (const [i, s] of r.segments.entries()) {
      if (!s.segmentId || segmentIds.has(s.segmentId)) errors.push(`段ID为空或重复：${s.segmentId}`);
      segmentIds.add(s.segmentId);
      if (s.type === 'arc') {
        if (!finite(s.center) || !Number.isFinite(s.radius) || s.radius <= 0) {
          errors.push(`环 ${r.ringId} 圆弧 ${s.segmentId} 圆心/半径非有限或非正`); validNumbers = false; continue;
        }
        const rFrom = Math.hypot(s.from[0] - s.center[0], s.from[1] - s.center[1]);
        const rTo = Math.hypot(s.to[0] - s.center[0], s.to[1] - s.center[1]);
        if (Math.abs(rFrom - s.radius) > ARC_TOL * Math.max(1, s.radius) ||
            Math.abs(rTo - s.radius) > ARC_TOL * Math.max(1, s.radius))
          errors.push(`环 ${r.ringId} 圆弧 ${s.segmentId} 半径与端点不符（端点距圆心 ${rFrom}/${rTo}，声明半径 ${s.radius}）`);
        if (Math.abs(arcSweep(s) - Math.PI / 2) > ARC_TOL)
          errors.push(`环 ${r.ringId} 圆弧 ${s.segmentId} 非90°圆弧（暂只支持四分之一圆弧）`);
      }
      if (!finite(s.from) || !finite(s.to)) { errors.push(`环 ${r.ringId} 有非有限点`); validNumbers = false; continue; }
      if (close(s.from, s.to)) errors.push(`环 ${r.ringId} 含零长度边 ${s.segmentId}`);
      if (!close(s.to, r.segments[(i + 1) % r.segments.length]!.from)) errors.push(`环 ${r.ringId} 不闭合：段 ${s.segmentId} 连接断开`);
    }
    if (!validNumbers) continue;
    usable.add(r);
    // 相邻切向：仅当 junction 至少含一段圆弧时要求相切；直线轮廓旧行为（任意转角）不变。
    for (let i = 0; i < r.segments.length; i++) {
      const a = r.segments[i]!, b = r.segments[(i + 1) % r.segments.length]!;
      if (a.type === 'line' && b.type === 'line') continue;
      const u = segDirOut(a), v = segDirIn(b);
      const nu = Math.hypot(u[0], u[1]), nv = Math.hypot(v[0], v[1]);
      if (nu <= EPS || nv <= EPS) continue;
      const crossJ = u[0] * v[1] - u[1] * v[0], dotJ = u[0] * v[0] + u[1] * v[1];
      if (Math.abs(crossJ) > ARC_TOL * nu * nv || dotJ <= 0)
        errors.push(`环 ${r.ringId} 段 ${a.segmentId} 与 ${b.segmentId} 不相切`);
    }
    const area2 = ringArea2(r);
    if (!Number.isFinite(area2)) errors.push(`环 ${r.ringId} 面积计算非有限`);
    else if (Math.abs(area2) <= EPS * EPS) errors.push(`环 ${r.ringId} 面积为零`);
    // 凸向：外环圆角弧必须凸向环外（弧心在外环材料侧），弧方向与环绕向一致。
    if (r.kind === 'outer' && Number.isFinite(area2)) {
      const ccw = area2 > 0;
      for (const s of r.segments) if (s.type === 'arc' && (s.direction === 'ccw') !== ccw)
        errors.push(`环 ${r.ringId} 圆弧 ${s.segmentId} 凸向错误：外环圆角弧方向须与环绕向一致`);
    }
    for (let i = 0; i < r.segments.length; i++) for (let j = i + 1; j < r.segments.length; j++) {
      const a = r.segments[i]!, b = r.segments[j]!;
      if (!curvesIntersect(a, b)) continue;
      const adjacent = j === i + 1 || (i === 0 && j === r.segments.length - 1);
      if (adjacent) {
        const shared = j === i + 1 ? a.to : a.from;
        const aOther = j === i + 1 ? a.from : a.to;
        const bOther = j === i + 1 ? b.to : b.from;
        if (pointOnCurve(aOther, b) || pointOnCurve(bOther, a) ||
            !(pointOnCurve(shared, a) && pointOnCurve(shared, b)))
          errors.push(`环 ${r.ringId} 自交/共线重叠（${a.segmentId}×${b.segmentId}）`);
      } else errors.push(`环 ${r.ringId} 自交/接触（${a.segmentId}×${b.segmentId}）`);
    }
  }
  const outer = outers[0];
  const inners = out.rings.filter(r => r.kind === 'inner' && usable.has(r));
  if (outer && usable.has(outer)) for (const r of inners) {
    if (!r.segments.every(s => pointInRing(s.from, outer) && !pointOnBoundary(s.from, outer)))
      errors.push(`内环 ${r.ringId} 未严格位于外环 ${outer.ringId} 内`);
    if (r.segments.some(s => outer.segments.some(o => curvesIntersect(s, o))))
      errors.push(`内环 ${r.ringId} 与外环 ${outer.ringId} 相交或接触`);
  }
  for (let i = 0; i < inners.length; i++) for (let j = i + 1; j < inners.length; j++) {
    const a = inners[i]!, b = inners[j]!;
    if (a.segments.some(s => b.segments.some(t => curvesIntersect(s, t))) ||
      pointInRing(a.segments[0]!.from, b) || pointInRing(b.segments[0]!.from, a))
      errors.push(`内环 ${a.ringId} 与内环 ${b.ringId} 相交、接触或互包`);
  }
  return errors;
}
export function segmentById(out: EvaluatedOutline, segmentId: string): EvaluatedSegment | undefined {
  return out.rings.flatMap(r => r.segments).find(s => s.segmentId === segmentId);
}
export function mirrorOutlineX(out: EvaluatedOutline): EvaluatedOutline {
  const mirror = ([x, y]: Pt2): Pt2 => [-x + 0, y];
  return { ...out, rings: out.rings.map(r => ({ ...r, segments: r.segments.map(s => {
    if (s.type === 'arc')
      return { ...s, from: mirror(s.from), to: mirror(s.to), center: mirror(s.center),
        direction: s.direction === 'ccw' ? 'cw' as const : 'ccw' as const };
    return { ...s, from: mirror(s.from), to: mirror(s.to) };
  }) })) };
}
function fillsRectangle(out: EvaluatedOutline, native: BoardDimensions): boolean {
  const ring = out.rings[0];
  if (out.rings.length !== 1 || ring?.kind !== 'outer') return false;
  const onSide = (a: number, b: number, target: number) => Math.abs(a - target) <= EPS && Math.abs(b - target) <= EPS;
  const boundary = ring.segments.every(({ type, from: [x1, y1], to: [x2, y2] }) =>
    type === 'line' && (onSide(x1, x2, 0) || onSide(x1, x2, native.W) || onSide(y1, y2, 0) || onSide(y1, y2, native.L)));
  const corners: Pt2[] = [[0, 0], [native.W, 0], [native.W, native.L], [0, native.L]];
  return boundary && corners.every(corner => ring.segments.some(segment => close(segment.from, corner)));
}

export function validatePanelOutlines(mod: CabinetModule, cabinetId: string, scope: Record<string, number>, panels: Panel[]): void {
  const issues: PanelIssue[] = [];
  // 全部板尺寸先求完，再注入稳定的模块panelId尺寸键；qty各实例尺寸相同。
  const dimensions: Record<string, number> = {};
  for (const p of panels) {
    const id = mod.panels[p.panelIndex]!.id;
    Object.assign(dimensions, { [`${id}.PL`]: p.length, [`${id}.PH`]: p.length,
      [`${id}.PW`]: p.width, [`${id}.PT`]: p.thickness });
  }
  const base = { ...scope, ...dimensions };
  for (const p of panels) {
    const pd = mod.panels[p.panelIndex]!;
    if (!pd.outline && !pd.nativeTransform) continue;
    const ids = pd.outline ? expandedBoardIds([p]) : [];
    for (let n = 1; n <= pd.qty; n++) {
      try {
        const out = evalOutline(pd, p, { ...base, ...(pd.qty > 1 ? { PI: n, PN: pd.qty } : {}) });
        if (pd.outline && !fillsRectangle(out, nativeDimensionsOf({ L: p.length, W: p.width, T: p.thickness }, pd.nativeTransform)))
          (p.irregularBoardIds ??= []).push(ids[n - 1]!);
        for (const message of validateRings(out)) issues.push({ panelId: p.panelId,
          field: `panels.${p.panelIndex}.outline`, message: pd.qty > 1 ? `第${n}件：${message}` : message });
      } catch (e) {
        if (!(e instanceof EvalError)) throw e;
        issues.push(...e.issues.map(issue => ({ ...issue, message: pd.qty > 1 ? `第${n}件：${issue.message}` : issue.message })));
      }
    }
  }
  if (issues.length) throw new EvalError(issues);
}
