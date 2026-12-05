// 单板原生局部坐标核对图。只读服务端求值结果；不另算孔位、不导出机床程序。
import type { EvaluatedSegment } from '../../core/outline';
export interface Ring2D { ringId: string; kind: 'outer' | 'inner'; segments: EvaluatedSegment[] }
export interface Hole2D { holeId: string; kind: 'HoleV' | 'HoleH' | 'SlotL'; face: 'A' | 'B';
  diameter: number; depth: number; start: [number, number, number]; end: [number, number, number] }
export interface Board2DInput {
  boardId: string; name: string; material: string; L: number; W: number; T: number; face: 'A' | 'B';
  faceEvidence?: 'verified' | 'unverified';
  faceSemantics?: { assemblyOutsideFace?: 'A' | 'B' | null; textureFrontFace?: 'A' | 'B' | null; machineFirstFace?: 'A' | 'B' | null };
  edgebandBySegment?: Record<string, number | null>;
  grainDirection?: [number, number] | null;
  outline: { rings: Ring2D[]; source: 'explicit' | 'default-rect' }; holes: Hole2D[];
}
export interface View2DOptions { showEdgeDims?: boolean; showDepthText?: boolean }
const NS = 'http://www.w3.org/2000/svg';
function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, text?: string): SVGElementTagNameMap[K] {
  const element = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}
const numberText = (n: number) => String(Math.round(n * 1000) / 1000 + 0);
/** 水平/垂直射线与真实外环及内环相交，取最近材料边界；不拿外包边代替缺口边。 */
function nearestBoundary(p: [number, number], axis: 0 | 1, rings: Ring2D[]): number | null {
  let nearest: number | null = null, distance = Infinity;
  const other = axis === 0 ? 1 : 0;
  for (const ring of rings) for (const s of ring.segments) {
    const d = s.to[other] - s.from[other];
    if (Math.abs(d) < 1e-9) continue;
    const t = (p[other] - s.from[other]) / d;
    if (t < -1e-9 || t > 1 + 1e-9) continue;
    const hit = s.from[axis] + t * (s.to[axis] - s.from[axis]);
    const delta = Math.abs(hit - p[axis]);
    if (delta < distance) { nearest = hit; distance = delta; }
  }
  return nearest;
}
export function boardSvg(input: Board2DInput, opts: View2DOptions = {}): SVGSVGElement {
  if (![input.L, input.W, input.T].every(v => Number.isFinite(v) && v > 0)) throw new Error('核对图板件尺寸无效');
  const sign = input.face === 'B' ? -1 : 1;
  const font = Math.max(9, Math.max(input.L, input.W) / 48), pad = font * 5, head = font * 6;
  const x0 = (sign < 0 ? -input.W : 0) - pad, y0 = -input.L - head;
  const svg = node('svg', { viewBox: `${x0} ${y0} ${input.W + pad * 2} ${input.L + head + pad * 2}`,
    role: 'img', 'aria-label': `${input.boardId} ${input.face}面结构核对图`, class: 'holes-board-svg' });
  const markerId = `arrow-${[...input.boardId].reduce((h, c) => (Math.imul(h, 31) + c.codePointAt(0)!) | 0, 7) >>> 0}`;
  const defs = node('defs');
  const marker = node('marker', { id: markerId, viewBox: '0 0 10 10', refX: 9, refY: 5,
    markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse', markerUnits: 'strokeWidth' });
  marker.append(node('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#466d8e' })); defs.append(marker); svg.append(defs);
  const title = node('text', { x: x0 + pad / 2, y: y0 + font * 1.5, 'font-size': font * 1.1,
    'font-weight': 600, fill: '#26333e', 'data-kind': 'board-head' },
  `${input.boardId} · ${input.name} · ${numberText(input.L)}×${numberText(input.W)}×${numberText(input.T)} mm · ${input.face} 面`);
  svg.append(title, node('text', { x: x0 + pad / 2, y: y0 + font * 3, 'font-size': font, fill: '#66737f' }, input.material));
  const semantics = input.faceSemantics;
  svg.append(node('text', { x: x0 + pad / 2, y: y0 + font * 4.5, 'font-size': font * 0.85, fill: '#87624c' },
    `${input.faceEvidence === 'verified' ? '面证据已验证' : '面证据未验证'} · 柜外 ${semantics?.assemblyOutsideFace ?? '未指定'} · 纹向正面 ${semantics?.textureFrontFace ?? '未指定'} · 机床首面 ${semantics?.machineFirstFace ?? '未指定'}`));
  // 坐标只在此镜像一次。文字单独正向布置，不把cx预先取负后再套scale。
  const geometry = node('g', { 'data-layer': 'geometry', transform: `scale(${sign} -1)` }); svg.append(geometry);
  const edgePath = (s: EvaluatedSegment) => s.type === 'arc'
    ? `A ${s.radius} ${s.radius} 0 0 ${s.direction === 'ccw' ? 1 : 0} ${s.to.join(' ')}`
    : `L ${s.to.join(' ')}`;
  const d = (ring: Ring2D) => ring.segments.length
    ? `M ${ring.segments[0]!.from.join(' ')} ${ring.segments.map(edgePath).join(' ')} Z` : '';
  geometry.append(node('path', { d: input.outline.rings.map(d).join(' '), fill: '#faf9f3', 'fill-rule': 'evenodd', stroke: 'none' }));
  for (const ring of input.outline.rings) {
    geometry.append(node('path', { d: d(ring), fill: 'none', stroke: '#56616b', 'stroke-width': 1.4,
      'vector-effect': 'non-scaling-stroke', 'stroke-dasharray': ring.kind === 'inner' ? '5 3' : 'none', 'data-ring': ring.ringId }));
    for (const s of ring.segments) if ((input.edgebandBySegment?.[s.segmentId] ?? 0) > 0) {
      const style = { stroke: '#6a9277', 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke',
        'data-kind': 'edgeband', 'data-segment-id': s.segmentId };
      geometry.append(s.type === 'arc'
        ? node('path', { ...style, fill: 'none', d: `M ${s.from.join(' ')} ${edgePath(s)}` })
        : node('line', { ...style, x1: s.from[0], y1: s.from[1], x2: s.to[0], y2: s.to[1] }));
    }
  }
  const label = (x: number, y: number, value: string, kind: string, color = '#466d8e') => svg.append(node('text', {
    x: sign * x, y: -y - font * 0.3, 'font-size': font * 0.82, 'text-anchor': 'middle', fill: color, 'data-kind': kind,
  }, value));
  const dimensionKeys = new Set<string>();
  const hasArc = input.outline.rings.some(ring => ring.segments.some(segment => segment.type === 'arc'));
  for (const hole of input.holes) {
    if (![...hole.start, ...hole.end, hole.diameter, hole.depth].every(Number.isFinite)) throw new Error(`核对图孔数据无效：${hole.holeId}`);
    const [x, y] = hole.start;
    if (hole.kind === 'HoleV') {
      const current = hole.face === input.face;
      geometry.append(node('circle', { cx: x, cy: y, r: hole.diameter / 2, fill: current ? '#6f9abd' : 'none',
        stroke: current ? '#355f81' : '#9faab3', 'stroke-width': 1.2, 'stroke-dasharray': current ? 'none' : '3 2',
        'vector-effect': 'non-scaling-stroke', 'data-kind': 'hole', 'data-hole-id': hole.holeId,
        'data-face': hole.face, 'data-visibility': current ? 'current-face' : 'opposite-face' }));
      if (opts.showEdgeDims !== false && current && !hasArc) for (const axis of [0, 1] as const) {
        const boundary = nearestBoundary([x, y], axis, input.outline.rings); if (boundary === null) continue;
        const key = `${axis}:${numberText(hole.start[axis])}:${numberText(boundary)}`; if (dimensionKeys.has(key)) continue; dimensionKeys.add(key);
        const end: [number, number] = [x, y]; end[axis] = boundary;
        geometry.append(node('line', { x1: x, y1: y, x2: end[0], y2: end[1], stroke: '#6e91a7', 'stroke-width': 0.8,
          'vector-effect': 'non-scaling-stroke', 'data-kind': 'edge-dim' }));
        label((x + end[0]) / 2, (y + end[1]) / 2, numberText(Math.abs(hole.start[axis] - boundary)), 'edge-dim-value');
      }
    } else if (hole.kind === 'HoleH') {
      geometry.append(node('line', { x1: x, y1: y, x2: hole.end[0], y2: hole.end[1], stroke: '#466d8e', 'stroke-width': 1.6,
        'marker-end': `url(#${markerId})`, 'vector-effect': 'non-scaling-stroke', 'data-kind': 'edge-hole-arrow', 'data-hole-id': hole.holeId }));
    }
    if (opts.showDepthText === true) label(x, y + font, `ø${numberText(hole.diameter)} 深${numberText(hole.depth)} ${hole.kind === 'HoleV' ? hole.face : '边'}`, 'depth');
  }
  if (input.grainDirection) {
    const length = Math.hypot(...input.grainDirection);
    if (length > 0) {
      const delta = input.grainDirection.map(v => v / length * Math.min(input.L, input.W) / 7);
      geometry.append(node('line', { x1: input.W / 2, y1: input.L / 2, x2: input.W / 2 + delta[0]!, y2: input.L / 2 + delta[1]!,
        stroke: '#8d7454', 'stroke-width': 1, 'marker-end': `url(#${markerId})`, 'data-kind': 'grain', 'vector-effect': 'non-scaling-stroke' }));
    }
  }
  svg.append(node('text', { x: x0 + pad / 2, y: pad, 'font-size': font * 0.85, fill: '#66737f' },
    '实心 本面孔 · 虚线 背面孔 · 箭头 边孔 · 绿线 封边 · 单位 mm'));
  return svg;
}
