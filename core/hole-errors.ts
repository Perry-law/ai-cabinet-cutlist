export type HoleErrorCode =
  | 'HOLE_AMBIGUOUS_PAIR'
  | 'HOLE_PAIR_NOT_TOUCHING'
  | 'HOLE_RULE_CONFLICT'
  | 'HOLE_NOT_CONFIGURED'
  | 'HOLE_OUT_OF_CONTOUR'
  | 'HOLE_COLLISION'
  | 'HOLE_STATION_DEGENERATE'
  | 'HOLE_FACE_UNVERIFIED'
  | 'HOLE_UNSUPPORTED_ARC'
  | 'HOLE_CAM_INTEGRITY'
  | 'HOLE_MOUTH_OCCLUDED';
export interface HoleErrorDetail { connectionId?: string; connectionIds?: string[]; boardId?: string; field?: string; holeIds?: string[]; boardIds?: string[]; stationId?: string }
export class HoleError extends Error {
  constructor(readonly code: HoleErrorCode, message: string, readonly detail: HoleErrorDetail = {}) {
    super(message);
    this.name = 'HoleError';
  }
}
