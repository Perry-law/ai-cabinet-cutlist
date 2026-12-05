import type { BoardGeometry, HoleRecord } from './connections';
import type { Triplet } from './holes';
import type { FaceName } from './module';
import { HoleError } from './hole-errors';

export interface CamIntegrityExpectation {
  connectionId: string; stationId: string; edge: BoardGeometry; receiver: BoardGeometry;
  cupFace: FaceName; receiverFace: FaceName; triplet: Triplet; hardwareProfileId: string; edgeSurfaceId: string;
}

/** Checks the three records at the generation boundary, before the set can enter an export manifest. */
export function checkCamTripletRecords(records: readonly HoleRecord[], expected: CamIntegrityExpectation): HoleError[] {
  const { connectionId, stationId, edge, receiver, triplet, cupFace, receiverFace } = expected;
  const related = records.filter(h => h.connectionId === connectionId && h.stationId === stationId);
  const fail = (message: string, holeIds = related.map(h => h.holeId), boardIds = [...new Set(related.map(h => h.boardId))]) =>
    new HoleError('HOLE_CAM_INTEGRITY', message, { connectionId, stationId, holeIds, boardIds, field: 'camTriplet' });
  if (related.length !== 3 || new Set(related.map(h => h.role)).size !== 3 ||
      !(['cup', 'rod', 'receiver'] as const).every(role => related.filter(h => h.role === role).length === 1))
    return [fail('三合一站位必须恰有 cup、rod、receiver 各一孔')];
  if (new Set(related.map(h => h.holeId)).size !== 3) return [fail('三合一站位孔 ID 必须唯一')];
  const byRole = Object.fromEntries(related.map(h => [h.role!, h])) as Record<'cup' | 'rod' | 'receiver', HoleRecord>;
  const checks: Array<{ role: 'cup' | 'rod' | 'receiver'; board: BoardGeometry; face: FaceName }> = [
    { role: 'cup', board: edge, face: cupFace }, { role: 'rod', board: edge, face: cupFace },
    { role: 'receiver', board: receiver, face: receiverFace },
  ];
  const errors: HoleError[] = [];
  for (const { role, board, face } of checks) {
    const actual = byRole[role], geometry = triplet[role], expectedStart = board.fromWorld(geometry.start), expectedEnd = board.fromWorld(geometry.end);
    const delta = actual.end.map((v, i) => v - actual.start[i]!);
    const nativeFace = actual.kind === 'HoleV' ? actual.face
      : Math.abs(delta[0]!) > 0 ? (delta[0]! > 0 ? 'L' : 'R')
      : Math.abs(delta[1]!) > 0 ? (delta[1]! > 0 ? 'D' : 'U') : undefined;
    const matches = actual.connectionId === connectionId && actual.stationId === stationId &&
      actual.holeId === `${stationId}/${role}` && actual.boardId === board.boardId && actual.kind === (role === 'rod' ? 'HoleH' : 'HoleV') &&
      actual.type === actual.kind && actual.face === face && Math.abs(actual.diameter - geometry.diameter) <= 0.005 &&
      actual.nativeFace === nativeFace && actual.edgeSurfaceId === expected.edgeSurfaceId &&
      actual.provenance.hardwareProfileId === expected.hardwareProfileId && actual.faceEvidence === board.faceEvidence &&
      actual.repeat === 1 && actual.start.every((v, i) => Math.abs(v - expectedStart[i]!) <= 0.005) &&
      actual.end.every((v, i) => Math.abs(v - expectedEnd[i]!) <= 0.005) &&
      Math.abs(actual.depth - Math.hypot(...actual.end.map((v, i) => v - actual.start[i]!))) <= 0.005;
    if (!matches) errors.push(fail(`三合一 ${role} 孔与声明板件/面/生成几何不一致`, [actual.holeId], [actual.boardId, board.boardId]));
  }
  return errors;
}
