import { HoleError } from './hole-errors';
import type { NativeTransform } from './module';
import type { Vec3 } from './pose';
export interface BoardDimensions { L: number; W: number; T: number }
const finitePoint = (p: Vec3): Vec3 => {
  if (p.length !== 3 || !p.every(Number.isFinite)) throw new HoleError('HOLE_PAIR_NOT_TOUCHING', 'nativeTransform 坐标非有限或运算溢出', { field: 'nativeTransform' });
  return p;
};
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** 模板 nativeTransform 是原生 BAN → canonical 局部；不是原生→装配世界。 */
export function nativeToCanonical(p: Vec3, nt: NativeTransform): Vec3 {
  finitePoint(p);
  return finitePoint(p.map((_, i) => nt.origin[i]! + p[0] * nt.xAxis[i]! + p[1] * nt.yAxis[i]! + p[2] * nt.zAxis[i]! + 0) as Vec3);
}
export function canonicalToNative(p: Vec3, nt: NativeTransform): Vec3 {
  finitePoint(p);
  const d = finitePoint(p.map((v, i) => v - nt.origin[i]!) as Vec3);
  return finitePoint([dot(d, nt.xAxis) + 0, dot(d, nt.yAxis) + 0, dot(d, nt.zAxis) + 0]);
}
/** 从 canonical 成品箱体逆映射求原生 X=宽/Y=长/Z=厚；PL/PW/PT 的公式含义不变。 */
export function nativeDimensionsOf(dims: BoardDimensions, nt?: NativeTransform): BoardDimensions {
  const invalid = (message: string): never => { throw new HoleError('HOLE_PAIR_NOT_TOUCHING', message, { field: 'nativeTransform' }); };
  if (![dims.L, dims.W, dims.T].every(v => Number.isFinite(v) && v > 0)) invalid('板件成品尺寸必须为正有限数');
  if (!nt) return { ...dims };
  if (!Array.isArray(nt.origin) || nt.origin.length !== 3 || !nt.origin.every(Number.isFinite)) invalid('nativeTransform.origin 必须为三维有限向量');
  const used = new Set<number>();
  for (const axis of [nt.xAxis, nt.yAxis, nt.zAxis]) {
    if (!Array.isArray(axis) || axis.length !== 3 || !axis.every(Number.isFinite)) invalid('nativeTransform 三轴必须有限');
    const i = axis.findIndex(v => Math.abs(v) === 1);
    if (i < 0 || axis.some((v, j) => j !== i && v !== 0) || used.has(i)) invalid('nativeTransform 必须是可逆的带符号轴置换');
    used.add(i);
  }
  if (nt.zAxis[0] !== 0 || nt.zAxis[1] !== 0 || Math.abs(nt.zAxis[2]) !== 1) invalid('nativeTransform 厚轴必须对应 canonical 厚轴，不得把加工厚面映到板边');
  const corners: Vec3[] = [];
  for (const x of [0, dims.W]) for (const y of [0, dims.L]) for (const z of [-dims.T, 0]) corners.push(canonicalToNative([x, y, z], nt));
  const min = [0, 1, 2].map(i => Math.min(...corners.map(p => p[i]!))) as Vec3;
  const max = [0, 1, 2].map(i => Math.max(...corners.map(p => p[i]!))) as Vec3;
  if (![...min, ...max].every(Number.isFinite)) invalid('nativeTransform 逆映射箱体非有限');
  const epsilon = 1e-7;
  if (Math.abs(min[0]) > epsilon || Math.abs(min[1]) > epsilon || Math.abs(max[2]) > epsilon || Math.abs(min[2] + dims.T) > epsilon) {
    invalid('nativeTransform 与成品箱体不一致：原生范围须为 [0,W]×[0,L]×[-T,0]');
  }
  const result = { W: max[0] - min[0], L: max[1] - min[1], T: dims.T };
  if (![result.W, result.L, result.T].every(v => Number.isFinite(v) && v > 0)) invalid('nativeTransform 原生尺寸非正或溢出');
  return result;
}
