import { z } from 'zod';
import type { NcPart } from './nc-writer';

const finite = z.number().finite();
const axis = z.object({
  source: z.enum(['x', 'y']),
  sign: z.union([z.literal(1), z.literal(-1)]),
  originMm: finite,
  minMm: finite,
  maxMm: finite,
}).strict().refine(a => a.minMm < a.maxMm, '轴行程上限必须大于下限');

/** Limits and origin are in the same work coordinates as the emitted program. */
export const NcCoordinatesSchema = z.object({
  workCoordinateSystem: z.string().trim().min(1),
  x: axis,
  y: axis,
}).strict().refine(c => c.x.source !== c.y.source, 'X/Y 必须分别取两个不同的排样轴');

export type NcCoordinates = z.infer<typeof NcCoordinatesSchema>;

export interface NcMachineFrame {
  profileId: string;
  profileSha256: string;
  coordinates: NcCoordinates;
  stockOrigin: { x: number; y: number };
}

export function mapNcRect(rect: NcPart, coordinates: NcCoordinates): NcPart {
  const along = (a: NcCoordinates['x']) => {
    const start = rect[a.source];
    const span = a.source === 'x' ? rect.w : rect.h;
    return [a.originMm + a.sign * (a.sign === 1 ? start : start + span), span] as const;
  };
  const [x, w] = along(coordinates.x);
  const [y, h] = along(coordinates.y);
  return { x, y, w, h };
}

export function assertNcTravel(rect: NcPart, coordinates: NcCoordinates, context: string): void {
  for (const [name, min, max] of [['x', rect.x, rect.x + rect.w], ['y', rect.y, rect.y + rect.h]] as const) {
    const travel = coordinates[name];
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < travel.minMm - 1e-9 || max > travel.maxMm + 1e-9)
      throw new Error(`NC_MACHINE_TRAVEL：${context} ${name.toUpperCase()}${min}–${max} 超出配置范围 ${travel.minMm}–${travel.maxMm}mm`);
  }
}
