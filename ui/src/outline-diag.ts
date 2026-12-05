// M4-A3：轮廓诊断（只读）。给「孔位」页签看结构用，不编辑、不重算孔位。
// 目的：把「这段轮廓到底合不合法、能不能被消费」变成屏幕上的一行字，而不是等导出才炸。
import { ringArea2, type EvaluatedRing } from '../../core/outline';
export interface DiagSegment {
  segmentId: string; type?: string; from: [number, number]; to: [number, number];
  center?: [number, number]; radius?: number; direction?: 'cw' | 'ccw';
}
export interface DiagRing { ringId: string; kind: 'outer' | 'inner'; segments: DiagSegment[] }
export interface RingDiag {
  ringId: string; kind: 'outer' | 'inner'; segmentCount: number;
  closed: boolean; selfIntersecting: boolean; area: number; arcCount: number; invalidArc: boolean;
}
export interface OutlineDiag {
  ok: boolean; rings: RingDiag[];
  /** 人话摘要，直接显示在页签上 */
  messages: string[];
}

const EPS = 1e-9;
const near = (a: [number, number], b: [number, number]): boolean =>
  Math.abs(a[0] - b[0]) <= EPS && Math.abs(a[1] - b[1]) <= EPS;
/** 有向面积的两倍（正=逆时针，负=顺时针；方向无关，取绝对值判面积） */
function twiceArea(segs: DiagSegment[]): number {
  let sum = 0;
  for (const s of segs) sum += s.from[0] * s.to[1] - s.to[0] * s.from[1];
  return sum;
}
const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
/** 两线段是否在内部真正相交（共享端点、共线接触都不算） */
function properCross(a: DiagSegment, b: DiagSegment): boolean {
  const p1 = a.from, p2 = a.to, p3 = b.from, p4 = b.to;
  if (near(p1, p3) || near(p1, p4) || near(p2, p3) || near(p2, p4)) return false;
  const d1 = cross(p3, p4, p1), d2 = cross(p3, p4, p2), d3 = cross(p1, p2, p3), d4 = cross(p1, p2, p4);
  return ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
    ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS));
}

function diagnoseRing(ring: DiagRing): RingDiag {
  const segs = ring.segments;
  const arcCount = segs.filter(s => s.type !== undefined && s.type !== 'line').length;
  const closed = segs.length >= 3 && segs.every((s, i) => {
    const next = segs[(i + 1) % segs.length]!;
    return near(s.to, next.from);
  });
  let selfIntersecting = false;
  for (let i = 0; i < segs.length && !selfIntersecting; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      if (j === i || (j + 1) % segs.length === i || (i + 1) % segs.length === j) continue;   // 相邻不算
      if (properCross(segs[i]!, segs[j]!)) { selfIntersecting = true; break; }
    }
  }
  const invalidArc = segs.some(s => s.type === 'arc' && (!s.center || !(s.radius! > 0) || !s.direction));
  return { ringId: ring.ringId, kind: ring.kind, segmentCount: segs.length, closed, selfIntersecting,
    area: Math.abs(invalidArc ? twiceArea(segs) : ringArea2(ring as EvaluatedRing)) / 2, arcCount, invalidArc };
}

/** 诊断已有轮廓；不合法也不会抛，交由调用方显示。 */
export function diagnoseOutline(outline: { rings: DiagRing[] } | null | undefined): OutlineDiag {
  if (!outline || !outline.rings.length) {
    return { ok: false, rings: [], messages: ['未声明轮廓（按矩形外包处理）'] };
  }
  const rings = outline.rings.map(diagnoseRing);
  const messages: string[] = [];
  const outers = rings.filter(r => r.kind === 'outer');
  if (outers.length !== 1) messages.push(`外环应恰好 1 个，实际 ${outers.length} 个`);
  for (const r of rings) {
    const label = r.kind === 'outer' ? '外环' : '内环';
    if (!r.closed) messages.push(`${label} ${r.ringId} 不闭合（${r.segmentCount} 段）`);
    if (r.selfIntersecting) messages.push(`${label} ${r.ringId} 自交（${r.segmentCount} 段）`);
    if (r.invalidArc) messages.push(`${label} ${r.ringId} 圆弧缺原生参数，尚不支持真形显示`);
    else if (r.arcCount) messages.push(`${label} ${r.ringId} 含 ${r.arcCount} 段原生圆弧（真形显示）`);
    if (r.closed && !r.selfIntersecting) {
      messages.push(`${label} ${r.ringId} ${r.segmentCount} 段 · ${Math.round(r.area)} mm²`);
    }
  }
  const ok = outers.length === 1 && rings.every(r => r.closed && !r.selfIntersecting && !r.invalidArc);
  return { ok, rings, messages };
}
