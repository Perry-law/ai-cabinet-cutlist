import type { BoardGeometry, HoleRecord } from './connections';
import { HoleError } from './hole-errors';
import type { Vec3 } from './pose';

export interface HoleMouthReview { warnings: HoleError[]; checkedCount: number; skippedCount: number }
const EPS = 1e-6;
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec3, b: Vec3): Vec3 => a.map((v, i) => v - b[i]!) as Vec3;
const intervalDistance = (x: number, lo: number, hi: number) => Math.max(lo - x, 0, x - hi);
function axisAlignedRect(board: BoardGeometry): boolean {
  if (!board.placement.located || board.outline.rings.length !== 1 || board.outline.rings[0]?.kind !== 'outer' ||
      board.outline.rings[0].segments.length !== 4 || board.outline.rings[0].segments.some(s => s.type !== 'line')) return false;
  const localCorners: Vec3[] = [[0, 0, 0], [board.W, 0, 0], [board.W, board.L, 0], [0, board.L, 0]];
  const outlineCorners = board.outline.rings[0]!.segments.flatMap(s => [s.from, s.to]);
  if (outlineCorners.some(p => !localCorners.some(c => Math.abs(p[0] - c[0]) <= EPS && Math.abs(p[1] - c[1]) <= EPS))) return false;
  const corners = localCorners;
  const world = corners.map(p => board.toWorld(p));
  for (let i = 0; i < 4; i++) {
    const d = sub(world[(i + 1) % 4]!, world[i]!);
    if (Math.abs(d.filter(v => Math.abs(v) > EPS).length - 1) > 0) return false;
  }
  return true;
}
function circleOverlapsRect(u: number, v: number, radius: number, rect: [number, number, number, number]): boolean {
  const du = Math.max(rect[0] - u, 0, u - rect[1]), dv = Math.max(rect[2] - v, 0, v - rect[3]);
  return Math.hypot(du, dv) < radius - EPS;
}
function aabbMayCoverMouth(board: BoardGeometry, mouth: Vec3, normal: Vec3, u: Vec3, v: Vec3, radius: number): boolean {
  const center = board.placement.center, half = board.placement.size3d.map(value => value / 2);
  const rel = sub(center, mouth);
  const projection = (axis: Vec3) => ({ mid: dot(rel, axis), extent: axis.reduce((sum, value, i) => sum + Math.abs(value) * half[i]!, 0) });
  const n = projection(normal), pu = projection(u), pv = projection(v);
  if (!(n.mid - n.extent < -EPS && n.mid + n.extent > EPS)) return false;
  return Math.hypot(intervalDistance(0, pu.mid - pu.extent, pu.mid + pu.extent),
    intervalDistance(0, pv.mid - pv.extent, pv.mid + pv.extent)) < radius + EPS;
}

/** Conditional geometry warning only: does a supported board occupy the outward cup-mouth disk? */
export function reviewCupMouthAccess(holes: readonly HoleRecord[], boards: ReadonlyMap<string, BoardGeometry>): HoleMouthReview {
  const cups = holes.filter(h => h.kind === 'HoleV' && (h.role === 'cup' || h.provenance.hardwareProfileId === 'pilot-face-operation'));
  const warnings: HoleError[] = []; let checkedCount = 0, skippedCount = 0;
  for (const cup of cups) {
    const owner = boards.get(cup.boardId);
    if (!owner?.placement.located || !axisAlignedRect(owner)) { skippedCount++; continue; }
    const mouth = owner.toWorld(cup.start), normal = owner.faceNormal(cup.face);
    const uAxis = owner.vectorToWorld([1, 0, 0]), vAxis = owner.vectorToWorld([0, 1, 0]);
    let unsupportedCandidate = false, blockedBy: string | undefined;
    for (const other of boards.values()) {
      if (other.boardId === owner.boardId) continue;
      if (!other.placement.located) { unsupportedCandidate = true; continue; }
      // Fast conservative broad phase: avoid transforming/projecting a far board for every cup.
      if (!aabbMayCoverMouth(other, mouth, normal, uAxis, vAxis, cup.diameter / 2)) continue;
      if (!axisAlignedRect(other)) {
        unsupportedCandidate = true;
        continue;
      }
      const localCorners: Vec3[] = [[0,0,0],[other.W,0,0],[other.W,other.L,0],[0,other.L,0]];
      const corners = [...localCorners.map(other.toWorld), ...localCorners.map(([x,y]) => other.toWorld([x,y,-other.T]))];
      const rel = corners.map(p => sub(p, mouth));
      const n = rel.map(p => dot(p, normal)), minN = Math.min(...n), maxN = Math.max(...n);
      // Only material extending outward through the mouth plane can mask access from that side.
      if (!(minN < -EPS && maxN > EPS)) continue;
      const projected = rel.map(p => [dot(p, uAxis), dot(p, vAxis)] as const);
      // Projection is rectangular only when board edges align with this mouth's local axes.
      const edgeVectors = [0, 1, 2, 3].map(i => { const a = projected[i]!, b = projected[(i + 1) % 4]!; return [b[0] - a[0], b[1] - a[1]] as [number, number]; });
      const xs = projected.map(p => p[0]), ys = projected.map(p => p[1]);
      const rect: [number, number, number, number] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      if (edgeVectors.some(([a, b]) => Math.abs(a) > EPS && Math.abs(b) > EPS)) {
        if (circleOverlapsRect(0, 0, cup.diameter / 2, rect)) unsupportedCandidate = true;
        continue;
      }
      if (circleOverlapsRect(0, 0, cup.diameter / 2, rect)) { blockedBy = other.boardId; break; }
    }
    if (blockedBy) warnings.push(new HoleError('HOLE_MOUTH_OCCLUDED', '杯孔口外侧与另一块板的实体范围重叠；若最终锁紧时仍在位，请人工核对装配动作',
      { connectionId: cup.connectionId, connectionIds: [cup.connectionId], ...(cup.stationId ? { stationId: cup.stationId } : {}),
        holeIds: [cup.holeId], boardId: cup.boardId, boardIds: [cup.boardId, blockedBy], field: 'cupMouthAccess' }));
    if (unsupportedCandidate && !blockedBy) skippedCount++;
    else checkedCount++;
  }
  return { warnings, checkedCount, skippedCount };
}
