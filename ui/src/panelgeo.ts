// M4-A1：板件真形几何。零渲染器依赖（只用 three 的 CPU 几何），jsdom 可测。
// 坐标：M3 的 outline 是原生 BAN 局部 2D（X=宽∈[0,W]，Y=长∈[0,L]）；
// 经 nativeTransform 落到 canonical（core/board-frame.ts 同一约定），再平移到以板中心为原点的
// 局部系（u 沿宽、v 沿长、z 沿厚，厚向居中 ∈[-T/2, T/2]）——与 core/pose.ts 的 FaceAxes
// 「局部原点=板中心」对齐。
import * as THREE from 'three';
import { sampleArc, type EvaluatedArcSegment } from '../../core/outline';

export interface ShapeSegment {
  segmentId: string; type?: string; from: [number, number]; to: [number, number];
  center?: [number, number]; radius?: number; direction?: 'cw' | 'ccw';
}
export interface ShapeRing { ringId: string; kind: 'outer' | 'inner'; segments: ShapeSegment[] }
export interface NativeTransformLike { origin: number[]; xAxis: number[]; yAxis: number[]; zAxis: number[] }
export interface BoardOutlineLike { rings: ShapeRing[]; source: 'explicit' | 'default-rect' }
export interface BoardShapeInput {
  L: number; W: number; T: number;
  outline: BoardOutlineLike | null;
  nativeTransform?: NativeTransformLike | null;
}
export type FallbackReason = 'no-outline' | 'unsupported-arc' | 'invalid-ring';
export interface BoardGeometryResult { geometry: THREE.BufferGeometry; trueShape: boolean; reason?: FallbackReason }

const EPS = 1e-7;
const finite2 = (p: [number, number]): boolean => Number.isFinite(p[0]) && Number.isFinite(p[1]);

/** 原生 2D → canonical 2D（z=0）：origin + x·xAxis + y·yAxis。 */
function toCanonical([x, y]: [number, number], nt?: NativeTransformLike | null): [number, number] {
  if (!nt) return [x, y];
  return [
    nt.origin[0]! + x * nt.xAxis[0]! + y * nt.yAxis[0]!,
    nt.origin[1]! + x * nt.xAxis[1]! + y * nt.yAxis[1]!,
  ];
}

function validTransform(nt?: NativeTransformLike | null): boolean {
  if (!nt) return true;
  const vectors = [nt.origin, nt.xAxis, nt.yAxis, nt.zAxis];
  if (vectors.some(v => !Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite))) return false;
  // 与 core/board-frame.ts 同口径：三轴必须是互不重复的带符号轴置换
  const used = new Set<number>();
  for (const axis of [nt.xAxis, nt.yAxis, nt.zAxis]) {
    const i = axis.findIndex(v => Math.abs(v) === 1);
    if (i < 0 || axis.some((v, j) => j !== i && v !== 0) || used.has(i)) return false;
    used.add(i);
  }
  return true;
}

/** 环 → 闭合点列（去重末点）。任何不合规都抛错，由调用方决定回退。 */
function ringPoints(ring: ShapeRing, nt?: NativeTransformLike | null): [number, number][] {
  if (!ring.segments.length) throw new Error('empty-ring');
  const points: [number, number][] = [];
  for (let i = 0; i < ring.segments.length; i++) {
    const s = ring.segments[i]!;
    const prev = ring.segments[(i - 1 + ring.segments.length) % ring.segments.length]!;
    const chained = Math.abs(prev.to[0] - s.from[0]) <= EPS && Math.abs(prev.to[1] - s.from[1]) <= EPS;
    if (!chained) throw new Error('not-closed');
    if (s.type !== undefined && s.type !== 'line' && s.type !== 'arc') throw new Error('bad-segment');
    if (!finite2(s.from) || !finite2(s.to)) throw new Error('bad-point');
    if (s.type === 'arc') {
      if (!s.center || !(s.radius! > 0) || !s.direction) throw new Error('arc');
      const sampled = sampleArc(s as EvaluatedArcSegment, 0.05);
      for (const p of sampled.slice(0, -1)) {
        if (!finite2(p)) throw new Error('bad-point');
        points.push(toCanonical(p, nt));
      }
    } else points.push(toCanonical(s.from, nt));
  }
  if (points.length < 3) throw new Error('too-few-points');
  return points;
}

const boxOf = (W: number, L: number, T: number): THREE.BufferGeometry =>
  new THREE.BoxGeometry(W, L, T);   // 已是居中原点，厚向 ±T/2

/**
 * 板件几何：显式轮廓走「形状+挤出」真形，缺省矩形走盒子（等价且更省）。
 * 回退时 **不抛错**，返回 reason，让 3D 区显式提示「简化显示」，不冒充真形。
 */
export function boardGeometry(input: BoardShapeInput): BoardGeometryResult {
  const { L, W, T } = input;
  if (![L, W, T].every(v => Number.isFinite(v) && v > 0)) throw new Error('板件成品尺寸必须为正有限数');
  if (!input.outline) return { geometry: boxOf(W, L, T), trueShape: false, reason: 'no-outline' };
  if (input.outline.source === 'default-rect') return { geometry: boxOf(W, L, T), trueShape: true };
  if (!validTransform(input.nativeTransform)) return { geometry: boxOf(W, L, T), trueShape: false, reason: 'invalid-ring' };
  try {
    const ringList = input.outline.rings;
    const outers = ringList.filter(r => r.kind === 'outer'), inners = ringList.filter(r => r.kind === 'inner');
    if (outers.length !== 1) throw new Error('outer-count');
    const local = (ring: ShapeRing): [number, number][] => ringPoints(ring, input.nativeTransform)
      .map(([x, y]) => [x - W / 2, y - L / 2] as [number, number]);
    const outer = local(outers[0]!);
    const shape = new THREE.Shape(outer.map(([x, y]) => new THREE.Vector2(x, y)));
    for (const inner of inners) {
      shape.holes.push(new THREE.Path(local(inner).map(([x, y]) => new THREE.Vector2(x, y))));
    }
    const geometry = new THREE.ExtrudeGeometry(shape, { depth: T, bevelEnabled: false, curveSegments: 1, steps: 1 });
    geometry.translate(0, 0, -T / 2);   // 挤出从 z=0 向 +T，居中到 ±T/2
    geometry.computeVertexNormals();
    return { geometry, trueShape: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { geometry: boxOf(W, L, T), trueShape: false,
      reason: message === 'arc' ? 'unsupported-arc' : 'invalid-ring' };
  }
}
