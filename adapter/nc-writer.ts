export interface NcPart { x: number; y: number; w: number; h: number }
export interface NcCutOptions {
  thickness?: number;
  obliqueLength?: number;
  closeLength?: number;
  seam?: 'BL' | 'BR';
  zPrecision?: 1 | 3;
}

/** Example geometry only. NC G-code requires an independently configured machine postprocessor. */
export const NC = { toolDiameter: 6, partGap: 7 };

export function pathRect(part: NcPart, toolDiameter = NC.toolDiameter): NcPart {
  if (!Number.isFinite(toolDiameter) || toolDiameter < 0) throw new Error('Invalid cutter diameter');
  if (![part.x, part.y, part.w, part.h].every(Number.isFinite) || part.w <= 0 || part.h <= 0)
    throw new Error('Invalid blank rectangle');
  const radius = toolDiameter / 2;
  return { x: part.x - radius, y: part.y - radius, w: part.w + toolDiameter, h: part.h + toolDiameter };
}

export function writeNc(_parts: NcPart[], _options: NcCutOptions = {}): never {
  throw new Error('NC_POSTPROCESSOR_REQUIRED：当前源码候选未随附机床后置处理器');
}
