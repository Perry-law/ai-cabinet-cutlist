import { z } from 'zod';
import type { BoardGeometry } from '../core/connections';
import type { BanBoardSpec } from './ban-writer';

/** Identity policy for our pilot job. This is not a decoder for historical vendor codes. */
export interface JobCabinetSource {
  sourceCabinetId: string;
  /** Actual single entities, including qty instance suffixes, in an explicitly reviewed order. */
  panels: readonly { sourceBoardId: string }[];
}
export interface JobIdentityEntry {
  sourceCabinetId: string;
  sourceBoardId: string;
  cabinetSequence: number;
  boardSequence: number;
  machineCode: string;
}
/** Serialize this object verbatim beside the project; never reconstruct from filenames. */
export interface JobIdentity {
  format: 1;
  basis: 'machine-board-code';
  orderId: string;
  entries: JobIdentityEntry[];
}

const sourceId = z.string().min(1).refine(s => s === s.trim() && !/[\x00-\x1f\x7f]/.test(s), '来源身份不得为空或含首尾空白/控制字符');
const orderSchema = z.string().regex(/^[0-9]{12}$/, 'orderId 必须是12位ASCII数字字符串');
const sourceSchema = z.array(z.object({ sourceCabinetId: sourceId,
  panels: z.array(z.object({ sourceBoardId: sourceId }).strict()).min(1).max(999),
}).strict()).min(1).max(99);
const identitySchema = z.object({
  format: z.literal(1), basis: z.literal('machine-board-code'), orderId: orderSchema,
  entries: z.array(z.object({ sourceCabinetId: sourceId, sourceBoardId: sourceId,
    cabinetSequence: z.number().int().min(1).max(99), boardSequence: z.number().int().min(1).max(999),
    machineCode: z.string(),
  }).strict()).min(1).max(99 * 999),
}).strict();
function fail(message: string): never { throw new Error(`JOB_IDENTITY：${message}`); }

/** A decimal string is intentional: 17 digits cannot safely be represented by JS Number. */
export function assertMachineCode(machineCode: string, orderId?: string): void {
  if (typeof machineCode !== 'string' || !/^[0-9]{17}$/.test(machineCode))
    fail('机床板号必须为17位ASCII数字字符串，禁止数值类型和截断/补位');
  if (machineCode.slice(12, 14) === '00' || machineCode.slice(14) === '000')
    fail('柜序号和板序号必须从1开始');
  if (orderId !== undefined) {
    orderSchema.parse(orderId);
    if (machineCode.slice(0, 12) !== orderId) fail('机床板号属于另一个订单');
  }
}

function allocate(orderId: string, cabinets: readonly JobCabinetSource[]): JobIdentity {
  orderSchema.parse(orderId);
  const parsed = sourceSchema.parse(cabinets), cabinetIds = new Set<string>(), boardIds = new Set<string>();
  const entries: JobIdentityEntry[] = [];
  for (const [cabinetIndex, cabinet] of parsed.entries()) {
    if (cabinetIds.has(cabinet.sourceCabinetId)) fail(`来源柜体重复：${cabinet.sourceCabinetId}`);
    cabinetIds.add(cabinet.sourceCabinetId);
    for (const [boardIndex, board] of cabinet.panels.entries()) {
      if (boardIds.has(board.sourceBoardId)) fail(`来源单板重复：${board.sourceBoardId}`);
      boardIds.add(board.sourceBoardId);
      const cabinetSequence = cabinetIndex + 1, boardSequence = boardIndex + 1;
      entries.push({ sourceCabinetId: cabinet.sourceCabinetId, sourceBoardId: board.sourceBoardId,
        cabinetSequence, boardSequence,
        machineCode: orderId + String(cabinetSequence).padStart(2, '0') + String(boardSequence).padStart(3, '0') });
    }
  }
  return { format: 1, basis: 'machine-board-code', orderId, entries };
}

function sameEntries(a: readonly JobIdentityEntry[], b: readonly JobIdentityEntry[]): boolean {
  return a.length === b.length && a.every((entry, i) => {
    const other = b[i]!;
    return entry.sourceCabinetId === other.sourceCabinetId && entry.sourceBoardId === other.sourceBoardId &&
      entry.cabinetSequence === other.cabinetSequence && entry.boardSequence === other.boardSequence &&
      entry.machineCode === other.machineCode;
  });
}

/** Validate persisted identities independently, including sequence continuity and all duplicates. */
function checkedIdentity(data: unknown): JobIdentity {
  const parsed = identitySchema.parse(data);
  const grouped = new Map<string, { sourceCabinetId: string; panels: { sourceBoardId: string }[] }>();
  const codes = new Set<string>();
  for (const entry of parsed.entries) {
    assertMachineCode(entry.machineCode, parsed.orderId);
    if (codes.has(entry.machineCode)) fail(`机床板号重复：${entry.machineCode}`);
    codes.add(entry.machineCode);
    let cabinet = grouped.get(entry.sourceCabinetId);
    if (!cabinet) {
      cabinet = { sourceCabinetId: entry.sourceCabinetId, panels: [] };
      grouped.set(entry.sourceCabinetId, cabinet);
    }
    cabinet.panels.push({ sourceBoardId: entry.sourceBoardId });
  }
  const expected = allocate(parsed.orderId, [...grouped.values()]);
  if (!sameEntries(parsed.entries, expected.entries)) fail('持久化映射的序号/板号/来源顺序不一致');
  return parsed;
}

/**
 * First call creates a map. Later calls MUST supply the saved map; any changed source entity
 * or ordering is rejected. Intentional structural changes need a new reviewed job identity.
 */
export function allocateJobIdentity(orderId: string, cabinets: readonly JobCabinetSource[], persisted?: unknown): JobIdentity {
  const expected = allocate(orderId, cabinets);
  if (persisted === undefined) return expected;
  const saved = checkedIdentity(persisted);
  if (saved.orderId !== orderId) fail('持久化映射 orderId 与当前订单不一致');
  if (!sameEntries(saved.entries, expected.entries)) fail('来源单板集合或显式顺序发生变化，与持久化映射不一致');
  return saved;
}

/** Fresh checked index; mutations to an earlier returned Map cannot modify the saved artifact. */
export function identityIndex(identity: unknown): ReadonlyMap<string, JobIdentityEntry> {
  return new Map(checkedIdentity(identity).entries.map(entry => [entry.sourceBoardId, entry]));
}

function rekeyComplete<T>(items: Iterable<T>, identity: JobIdentity, sourceOf: (item: T) => string,
  change: (item: T, entry: JobIdentityEntry) => T): T[] {
  const index = identityIndex(identity), output = new Map<string, T>();
  for (const item of items) {
    const source = sourceOf(item), entry = index.get(source);
    if (!entry) fail(`导出中含未知来源板：${source}`);
    if (output.has(source)) fail(`导出中来源板重复：${source}`);
    output.set(source, change(item, entry));
  }
  const missing = [...index.keys()].filter(source => !output.has(source));
  if (missing.length) fail(`导出缺少来源板：${missing.join('、')}`);
  // Export order follows the explicit persisted identity, even if the geometry iterable changed order.
  return [...index.keys()].map(source => output.get(source)!);
}

/**
 * Export view only: preserves source panel/placement IDs and all geometric functions/coordinates.
 * The new boardId invalidates old Grain frameHash; resolve a NEW declaration on these views.
 * Core connection solving and hole pairing must finish under their original IDs first.
 */
export function rekeyBoardGeometries(boards: Iterable<BoardGeometry>, identity: JobIdentity): BoardGeometry[] {
  return rekeyComplete(boards, identity, board => board.boardId, (board, entry) => ({ ...board, boardId: entry.machineCode }));
}

/**
 * Apply after source-ID hole filtering, before Grain template/resolve and serialization.
 * Clears cached raw Grain; never transplants a resolved declaration to a new spec hash.
 */
export function rekeyBanSpecs(boards: Iterable<BanBoardSpec>, identity: JobIdentity): BanBoardSpec[] {
  return rekeyComplete(boards, identity, board => board.code, (board, entry) => {
    if (board.orderId && board.orderId !== identity.orderId) fail(`BAN 来源板属于另一个订单：${board.code}`);
    const { grain: _oldGrain, ...rest } = board;
    return { ...rest, code: entry.machineCode, orderId: identity.orderId };
  });
}

/** Data contract for either an SVG/PDF renderer. QR content is separate from machine lookup. */
export function labelIdentity(identity: JobIdentity, sourceBoardId: string, assemblyCode: string): {
  boardCode: string; banCode: string; banFileName: string; assemblyCode: string;
} {
  const entry = identityIndex(identity).get(sourceBoardId);
  if (!entry) fail(`标签含未知来源板：${sourceBoardId}`);
  if (typeof assemblyCode !== 'string' || !assemblyCode.trim() || assemblyCode !== assemblyCode.trim())
    fail('标签缺明确的安装二维码内容');
  if (assemblyCode === entry.machineCode) fail('安装二维码与机床板号条码不得共用内容');
  return { boardCode: entry.machineCode, banCode: entry.machineCode,
    banFileName: `${entry.machineCode}.ban`, assemblyCode };
}
