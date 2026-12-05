import { evaluate } from './formula';
import { HoleError } from './hole-errors';
import type { StationSpec } from './module';
import type { Vec3 } from './pose';

export interface CamMachining {
  cupDiameter: number; cupDepth: number; setback: number;
  rodDiameter: number; rodDepth: number;
  receiverDiameter: number; receiverDepth: number;
}
export interface HardwareProfile {
  hardwareId: string;
  category: 'cam' | 'hinge_full' | 'hinge_half' | 'hinge_inset' | 'slide' | 'shelf_pin';
  manufacturer: string | null; sku: string | null;
  nominal: { cupDiameter: number; cupDepth: number };
  machining: CamMachining;
  applies: { thicknessMin: number; thicknessMax: number };
  evidence: { source: string; status: 'verified' | 'pending' | 'unknown' };
}
export interface TripletHole { diameter: number; start: Vec3; end: Vec3 }
export interface Triplet { cup: TripletHole; rod: TripletHole; receiver: TripletHole }
const MACHINING_FIELDS = ['cupDiameter', 'cupDepth', 'setback', 'rodDiameter', 'rodDepth', 'receiverDiameter', 'receiverDepth'] as const;
const AXIS_TOLERANCE = 1e-9;
const finiteVec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

/** 已给定入点/钻向/杯面后的三孔算术；不负责自动选板、接触或站位。 */
export function generateCamTriplet(point: Vec3, inward: Vec3, cupOutward: Vec3,
  thickness: number, m: CamMachining): Triplet {
  const invalid = (field: string, message: string): never => {
    throw new HoleError('HOLE_NOT_CONFIGURED', message, { field });
  };
  for (const [field, vector] of [['point', point], ['inward', inward], ['cupOutward', cupOutward]] as const) {
    if (!finiteVec(vector)) invalid(`triplet.${field}`, '三孔坐标/方向必须为三维有限向量');
  }
  if (!Number.isFinite(thickness) || thickness <= 0) invalid('triplet.thickness', '板厚必须为正有限数');
  if (!m || typeof m !== 'object') invalid('machining', '缺少五金加工尺寸');
  for (const field of MACHINING_FIELDS) {
    if (!Number.isFinite(m[field]) || m[field] <= 0) invalid(`machining.${field}`, '五金加工尺寸必须全部为正有限数');
  }
  if (m.cupDepth > thickness) invalid('machining.cupDepth', '杯深不得超过板厚');
  const dot = inward[0] * cupOutward[0] + inward[1] * cupOutward[1] + inward[2] * cupOutward[2];
  if (Math.abs(Math.hypot(...inward) - 1) > AXIS_TOLERANCE ||
    Math.abs(Math.hypot(...cupOutward) - 1) > AXIS_TOLERANCE || Math.abs(dot) > AXIS_TOLERANCE) {
    invalid('triplet.axes', 'inward 与 cupOutward 必须为单位正交向量（u⊥n）');
  }
  const add = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] + k * b[0], a[1] + k * b[1], a[2] + k * b[2]];
  // 逐式移植 reference_cam_geometry.py：杯从厚面钻入，杆/预埋从共同入点沿相反方向钻入。
  const cupStart = add(add(point, inward, m.setback), cupOutward, thickness / 2);
  const result: Triplet = {
    cup: { diameter: m.cupDiameter, start: cupStart, end: add(cupStart, cupOutward, -m.cupDepth) },
    rod: { diameter: m.rodDiameter, start: [...point], end: add(point, inward, m.rodDepth) },
    receiver: { diameter: m.receiverDiameter, start: [...point], end: add(point, inward, -m.receiverDepth) },
  };
  if (Object.values(result).some(hole => !finiteVec(hole.start) || !finiteVec(hole.end))) {
    invalid('triplet.output', '三孔坐标运算溢出');
  }
  return result;
}

const stationError = (field: string, message: string): HoleError =>
  new HoleError('HOLE_STATION_DEGENERATE', message, { field });

/** 返回相对 contact.origin 的绝对标量；count 为每区段数量。 */
export function equalStations(from: number, to: number, e0: number, e1: number, n: number): number[] {
  if (![from, to, e0, e1].every(Number.isFinite)) throw stationError('station.range', '区段端点与端距必须有限');
  if (from >= to) throw stationError('station.range', '站位区段必须 from < to');
  if (e0 < 0 || e1 < 0) throw stationError('station.inset', '站位端距不得为负数');
  if (!Number.isSafeInteger(n) || n < 2 || n > 0xffffffff) {
    throw stationError('station.count', '等分数量必须为可表示的整数且 ≥2；单孔请用 explicit');
  }
  const clearance = (to - from) - e0 - e1;
  if (!Number.isFinite(clearance) || clearance <= 0) throw stationError('station.clearance', '等分净距 (to−from)−e0−e1 必须为正有限数');
  const stations = Array.from({ length: n }, (_, i) => from + e0 + i * clearance / (n - 1));
  if (stations.some((s, i) => !Number.isFinite(s) || s < from || s > to || (i > 0 && s <= stations[i - 1]!))) {
    throw stationError('station.output', '站位坐标溢出、越界或浮点精度导致重合');
  }
  return stations;
}

export function resolveStations(spec: StationSpec, segs: { from: number; to: number }[],
  scope: Record<string, number>): { segmentIndex: number; station: number }[] {
  if (!Array.isArray(segs) || segs.length === 0) throw stationError('contact.segments', '至少需要一个真实接缝区段');
  segs.forEach((segment, i) => {
    if (!segment || !Number.isFinite(segment.from) || !Number.isFinite(segment.to) || segment.from >= segment.to ||
      (i > 0 && segment.from <= segs[i - 1]!.to)) {
      throw stationError(`contact.segments.${i}`, '区段须有限、from < to、有序且不交叠（不可共享边界）');
    }
  });
  const valueOf = (value: number | string, field: string): number => {
    try {
      const valueNumber = typeof value === 'number' ? value : evaluate(value, scope);
      if (!Number.isFinite(valueNumber)) throw new Error('求值结果不是有限数');
      return valueNumber;
    } catch (error) {
      throw stationError(field, `站位公式求值失败：${(error as Error).message}`);
    }
  };
  if (spec.mode === 'equal') {
    const count = valueOf(spec.count, 'stations.count');
    const e0 = valueOf(spec.e0, 'stations.e0'), e1 = valueOf(spec.e1, 'stations.e1');
    return segs.flatMap((segment, segmentIndex) =>
      equalStations(segment.from, segment.to, e0, e1, count).map(station => ({ segmentIndex, station })));
  }
  if (spec.mode !== 'explicit') throw stationError('stations.mode', '未知站位模式');
  if (!Array.isArray(spec.list) || spec.list.length === 0) throw stationError('stations.list', 'explicit 至少声明一个站位');
  const seen = new Set<number>();
  return spec.list.map((entry, i) => {
    if (!Number.isInteger(entry.segment) || entry.segment < 0 || entry.segment >= segs.length) {
      throw stationError(`stations.list.${i}.segment`, 'explicit 的 segment 索引超出接缝区段');
    }
    const station = valueOf(entry.station, `stations.list.${i}.station`), segment = segs[entry.segment]!;
    if (station <= segment.from || station >= segment.to) throw stationError(`stations.list.${i}.station`, 'explicit 站位必须在所属区段开区间内，不得落入缺口或边界');
    if (seen.has(station)) throw stationError(`stations.list.${i}.station`, 'explicit 站位重复');
    seen.add(station);
    return { segmentIndex: entry.segment, station };
  });
}
