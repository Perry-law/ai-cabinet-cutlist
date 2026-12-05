import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BoardGeometry } from '../core/connections';

/** Observed native values only. No canonical length/width → DIR_* inference. */
export type BanNativeGrain = 'DIR_VER' | 'DIR_NONE';
export interface BanGrainEntry {
  boardId: string;
  frameHash: string;
  value: BanNativeGrain | null;
  evidence: string | null;
}
export interface BanGrainMap { format: 1; basis: 'ban-native'; entries: BanGrainEntry[] }
export interface ResolvedBanGrain { value: BanNativeGrain; evidence: string; frameHash: string; specHash: string }
export interface NativeBanGrainSpec {
  code: string; width: number; height: number; thickness: number; material: string;
  outline: [number, number, number][];
}

const MapSchema = z.object({
  format: z.literal(1), basis: z.literal('ban-native'),
  entries: z.array(z.object({
    boardId: z.string().min(1), frameHash: z.string().regex(/^[a-f0-9]{64}$/),
    value: z.enum(['DIR_VER', 'DIR_NONE']).nullable(), evidence: z.string().nullable(),
  }).strict()),
}).strict();

// Canonical serialization: object insertion order is immaterial; numeric vectors and
// contour traversal remain ordered. Never let JSON silently turn NaN/Infinity into null.
function stable(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('BAN Grain 框架包含非有限几何数值');
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  throw new Error('BAN Grain 框架包含缺失或不可编码字段');
}

/** Writer boundary stamp: cached frame approvals cannot authorize changed native BAN geometry. */
export function nativeBanSpecHash(spec: NativeBanGrainSpec): string {
  // Select only the contract fields: a BanBoardSpec also has holes/names/metadata.
  return createHash('sha256').update(stable({
    contract: 'ban-native-grain-spec-v1', code: spec.code, width: spec.width, height: spec.height,
    thickness: spec.thickness, material: spec.material, outline: spec.outline,
  })).digest('hex');
}

function boardSpecHash(board: BoardGeometry): string {
  const outer = board.outline.rings.find(r => r.kind === 'outer');
  if (!outer) throw new Error(`BAN Grain 框架缺外环轮廓：${board.boardId}`);
  return nativeBanSpecHash({ code: board.boardId, width: board.W, height: board.L,
    thickness: board.T, material: board.panel.material,
    outline: outer.segments.map(s => [s.from[0], s.from[1], 0]),
  });
}

function frameHash(board: BoardGeometry): string {
  return createHash('sha256').update(stable({
    contract: 'ban-native-grain-frame-v1', boardId: board.boardId,
    native: { W: board.W, L: board.L, T: board.T },
    material: board.panel.material,
    canonicalGrain: board.panel.grain, grainDirection: board.grainDirection,
    nativeTransform: board.nativeTransform ?? {
      origin: [0, 0, 0], xAxis: [1, 0, 0], yAxis: [0, 1, 0], zAxis: [0, 0, 1],
    },
    outline: board.outline,
  })).digest('hex');
}

function indexBoards(boards: Iterable<BoardGeometry>): Map<string, BoardGeometry> {
  const indexed = new Map<string, BoardGeometry>();
  for (const board of boards) {
    if (!board.boardId || !board.boardId.trim()) throw new Error('BAN Grain 板件缺 boardId');
    if (indexed.has(board.boardId)) throw new Error(`BAN Grain 板件身份重复：${board.boardId}`);
    indexed.set(board.boardId, board);
  }
  return indexed;
}

/** Review artifact only: every actual entity (#i included) starts explicitly unconfigured. */
export function makeBanGrainTemplate(boards: Iterable<BoardGeometry>): BanGrainMap {
  const indexed = indexBoards(boards);
  return { format: 1, basis: 'ban-native', entries: [...indexed.keys()].sort().map(boardId => ({
    boardId, frameHash: frameHash(indexed.get(boardId)!), value: null, evidence: null,
  })) };
}

/** A complete native declaration must cover the exact entity set and current local frames. */
export function resolveBanGrains(map: unknown, boards: Iterable<BoardGeometry>): Map<string, ResolvedBanGrain> {
  const data = MapSchema.parse(map), indexed = indexBoards(boards);
  const resolved = new Map<string, ResolvedBanGrain>();
  for (const entry of data.entries) {
    if (resolved.has(entry.boardId)) throw new Error(`BAN Grain 声明板号重复：${entry.boardId}`);
    const board = indexed.get(entry.boardId);
    if (!board) throw new Error(`BAN Grain 声明含未知板件：${entry.boardId}`);
    if (entry.frameHash !== frameHash(board)) throw new Error(`BAN Grain 声明已失效（frameHash）：${entry.boardId}`);
    if (entry.value === null) throw new Error(`BAN Grain 未配置 value：${entry.boardId}`);
    if (!entry.evidence?.trim()) throw new Error(`BAN Grain 缺非空证据 evidence：${entry.boardId}`);
    resolved.set(entry.boardId, { value: entry.value, evidence: entry.evidence, frameHash: entry.frameHash,
      specHash: boardSpecHash(board) });
  }
  const missing = [...indexed.keys()].filter(id => !resolved.has(id));
  if (missing.length) throw new Error(`BAN Grain 缺件声明：${missing.join('、')}`);
  return resolved;
}
