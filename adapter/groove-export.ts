import type { GrooveInstance } from '../core/grooves';
import type { BanBoardSpec, BanHoleSpec } from './ban-writer';

function assertSlotBounds(slot: GrooveInstance, board: BanBoardSpec): void {
  const g = slot.geometry, points = board.outline;
  if (points.length < 4) throw new Error(`GROOVE_BOUNDS：槽${slot.grooveId}缺实际板轮廓`);
  const xs = points.map(point => point[0]), ys = points.map(point => point[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9;
  if (!close(maxX - minX, board.width) || !close(maxY - minY, board.height)) throw new Error('GROOVE_BOUNDS：实际轮廓与板宽高达不到一致');
  const corners = new Set(points.map(point => `${point[0]},${point[1]}`));
  for (const [x, y] of [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]])
    if (!corners.has(`${x},${y}`)) throw new Error('GROOVE_OUTLINE：首版槽桥只接受明确矩形板');
  if (points.some(point => (!close(point[0], minX) && !close(point[0], maxX)) || (!close(point[1], minY) && !close(point[1], maxY))))
    throw new Error('GROOVE_OUTLINE：非矩形/缺口板槽边界未支持');
  const endpoints = [g.start, g.end];
  if (endpoints.some(point => point[0] < minX || point[0] > maxX || point[1] < minY || point[1] > maxY))
    throw new Error(`GROOVE_BOUNDS：槽${slot.grooveId}中心路径超出实际板件`);
  const vertical = close(g.start[0], g.end[0]), horizontal = close(g.start[1], g.end[1]);
  const radius = g.widthMm / 2;
  if (vertical) {
    if (g.start[0] - radius < minX || g.start[0] + radius > maxX) throw new Error(`GROOVE_BOUNDS：槽${slot.grooveId}宽度扫掠出界`);
  } else if (horizontal) {
    if (g.start[1] - radius < minY || g.start[1] + radius > maxY) throw new Error(`GROOVE_BOUNDS：槽${slot.grooveId}宽度扫掠出界`);
  } else {
    for (const point of endpoints) for (const dx of [-radius, radius]) for (const dy of [-radius, radius])
      if (point[0] + dx < minX || point[0] + dx > maxX || point[1] + dy < minY || point[1] + dy > maxY)
        throw new Error(`GROOVE_BOUNDS：斜槽保守扫掠超出实际板件，开口斜槽需独立规则`);
  }
}

export function grooveToBanSlot(slot: GrooveInstance, board: BanBoardSpec, currentRevision: number): BanHoleSpec {
  if (slot.state !== 'configured') throw new Error(`GROOVE_STATE：槽${slot.grooveId}未配置或已失效`);
  if (slot.revision > currentRevision) throw new Error(`GROOVE_REVISION：槽${slot.grooveId}来自未来/不匹配revision`);
  if (slot.execution.kind !== 'current-ban-mpr' || !slot.execution.profileId)
    throw new Error(`GROOVE_EXECUTION：槽${slot.grooveId}不属于有profile的当前BAN/MPR工序`);
  if (slot.scope.purpose === 'unknown') throw new Error(`GROOVE_PURPOSE：槽${slot.grooveId}用途未知`);
  const g = slot.geometry;
  if (g.form !== 'recessed' && g.form !== 'stopped')
    throw new Error(`GROOVE_FORM：槽${slot.grooveId}为通透/未知形态，不走当前铣槽桥`);
  if (board.thickness !== g.boardThicknessMm)
    throw new Error(`GROOVE_BOARD_THICKNESS：槽${slot.grooveId}声明板厚${g.boardThicknessMm}与实际${board.thickness}不符`);
  const expectedZ = g.nativeFace === 'A' ? -g.depthMm : g.depthMm - g.boardThicknessMm;
  if (![...g.start, ...g.end].every(value => Number.isFinite(value)) ||
    Math.abs(g.start[2] - expectedZ) > 1e-9 || Math.abs(g.end[2] - expectedZ) > 1e-9)
    throw new Error(`GROOVE_DEPTH：槽${slot.grooveId}的Z与加工面/板厚/深度不符`);
  assertSlotBounds(slot, board);
  return { kind: 'SlotL', face: g.nativeFace, width: g.widthMm,
    start: [...g.start], end: [...g.end], name: slot.grooveId, isCuted: 0 };
}
