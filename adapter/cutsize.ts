// 封边扣减：成品长度减前后边厚度，成品宽度减左右边厚度。
export const EDGEBAND_AXIS_ASSUMPTION = 'length=F/B, width=L/R' as const;
export interface EdgeFlags { F: number; B: number; L: number; R: number }
export interface CutSize { L: number; W: number; deduct: { L: number; R: number; F: number; B: number } }

/** 按每条边各自的封边厚度（mm）计算开料尺寸。 */
export function cutSize(L: number, W: number, edges: EdgeFlags): CutSize {
  if (![L, W].every(v => Number.isFinite(v) && v > 0)) throw new Error('成品尺寸必须为正有限数');
  for (const [k, v] of Object.entries(edges)) if (!Number.isFinite(v) || v < 0) throw new Error(`封边值 ${k} 必须为非负有限数`);
  const d = {
    L: edges.L, R: edges.R, F: edges.F, B: edges.B,
  };
  const outL = L - d.F - d.B, outW = W - d.L - d.R;
  if (outL <= 0 || outW <= 0) throw new Error(`扣减后开料尺寸非正（${outL}×${outW}），检查封边/尺寸`);
  return { L: outL, W: outW, deduct: d };
}

/**
 * **机器几何量化合同**：尺寸/板厚一律按 1e-3 取整后再比较与输出。
 * 排样 CSV、料单期望、逐件比较三处必须共用这一个函数——
 * 共用同一量化函数，避免舍入差异造成尺寸误判。
 */
export const quantizeMm = (v: number): number => Math.round(v * 1000) / 1000;
