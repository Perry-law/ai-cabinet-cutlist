// 将板件轮廓、板号与配置好的孔槽转换为 BAN 兼容草稿。
import type { Vec3 } from '../core/pose';

export type BanHoleKind = 'HoleV' | 'HoleH' | 'SlotL';
export interface BanHoleSpec {
  kind: BanHoleKind;
  /** HoleV: A|B；HoleH: L|R|D|U；SlotL: A|B */
  face: string;
  /** 孔型必填（HoleV/HoleH）。槽型不填，改用 width。 */
  diameter?: number;
  /** 槽宽（SlotL 必填）。槽宽由调用方显式提供。 */
  width?: number;
  start: Vec3;
  end: Vec3;
  name?: string;
  /** 0=当前工序加工（默认）；-1=不由当前工序执行（BAN 原文语义，不是"未加工"） */
  isCuted?: 0 | -1;
}
export interface BanBoardSpec {
  /** 板号（BAN Code）。M3 的稳定板 ID：模块 panelId + 实例号 */
  code: string;
  name: string;
  /** 原生 Width（X） */
  width: number;
  /** 原生 Hight（Y） */
  height: number;
  thickness: number;
  material: string;
  /** 原文 Grain：如 DIR_VER。**不做长度/宽度→DIR_* 的猜测映射**，由调用方给原文 */
  grain?: string;
  /** 原文 EdgeFBLR：四值 0/1，问号位表示未配置 */
  edgeband?: [number, number, number, number];
  cabinetName?: string;
  orderName?: string;
  /**
   * 加工面数（BAN PlaneSize）。缺省按是否存在 B 面加工记录判定。
   */
  planeSize?: 1 | 2;
  /** 订单元数据按调用方提供的值写入，缺省为空串。 */
  createName?: string;
  dealerName?: string;
  orderId?: string;
  orderMakeDate?: string;
  customerPhone?: string;
  customerAddress?: string;
  openDoorDirection?: string;
  /** 原生 XY 轮廓点（z 一般为 0）；首尾不闭合时自动补首点 */
  outline: Vec3[];
  holes: BanHoleSpec[];
  /** PlaneNo，默认 A */
  planeNo?: string;
}
export interface BanDocumentMeta { time?: string; version?: string; sourceType?: string }

const HOLE_FACES: Record<BanHoleKind, string[]> =
  { HoleV: ['A', 'B'], HoleH: ['L', 'R', 'D', 'U'], SlotL: ['A', 'B'] };
const finite = (v: number): boolean => Number.isFinite(v);
const fail = (message: string): never => { throw new Error(`BAN 写出：${message}`); };
const esc = (s: string): string => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const num3 = (v: number): string => {
  if (!finite(v)) fail(`数值非有限：${v}`);
  const r = Number(v.toFixed(3));
  return (Object.is(r, -0) ? 0 : r).toFixed(3);
};
/** 数值最多三位小数，省略尾随零。 */
const scalar = (v: number): string => {
  if (!finite(v)) fail(`数值非有限：${v}`);
  const r = Number(v.toFixed(3));
  return String(Object.is(r, -0) ? 0 : r);
};

function boardAttrs(b: BanBoardSpec, meta: Required<BanDocumentMeta>): string {
  if (!b.code) fail('板号不能为空');
  if (!b.name) fail(`${b.code} 缺板名`);
  if (!b.material) fail(`${b.code} 缺材质`);
  for (const [k, v] of [['Width', b.width], ['Hight', b.height], ['Thickness', b.thickness]] as const) {
    if (!finite(v) || v <= 0) fail(`${b.code} ${k} 必须为正有限数（收到 ${v}）`);
  }
  const edge = b.edgeband ? b.edgeband.join(' ,') : '';
  // 保持属性输出的稳定顺序，便于下游兼容与比对。
  const planeSize = b.planeSize ?? (b.holes.some(h => h.face === 'B') ? 2 : 1);
  return [
    'CustomerName=""', `CreateName="${esc(b.createName ?? '')}"`, `Name="${esc(b.name)}"`,
    `Width="${scalar(b.width)}"`, `OpenDoorDirection="${esc(b.openDoorDirection ?? '')}"`,
    `OrderName="${esc(b.orderName ?? '')}"`, `Thickness="${scalar(b.thickness)}"`,
    `Grain="${esc(b.grain ?? '')}"`, `PlaneNo="${esc(b.planeNo ?? 'A')}"`,
    `OrderMakeDate="${esc(b.orderMakeDate ?? '')}"`, `Code="${esc(b.code)}"`,
    `DealerName="${esc(b.dealerName ?? '')}"`, `CabinetName="${esc(b.cabinetName ?? '')}"`,
    `CustomerPhone="${esc(b.customerPhone ?? '')}"`, `Material="${esc(b.material)}"`,
    `OrderId="${esc(b.orderId ?? '')}"`, `CustomerAddress="${esc(b.customerAddress ?? '')}"`,
    `EdgeFBLR="${esc(edge)}"`, `Hight="${scalar(b.height)}"`, `PlaneSize="${planeSize}"`,
  ].join(' ');
}

function holeElement(h: BanHoleSpec, code: string): string {
  const faces = HOLE_FACES[h.kind];
  if (!faces) fail(`${code} 未知孔型 ${h.kind}`);
  if (!faces.includes(h.face)) fail(`${code} ${h.kind} 面 ${h.face} 不合法（允许 ${faces.join('/')}）`);
  const isSlot = h.kind === 'SlotL';
  const dim = isSlot ? h.width : h.diameter;
  const size = dim === undefined || !finite(dim) || dim <= 0
    ? fail(isSlot ? `${code} 槽宽必须为正有限数` : `${code} 孔径必须为正有限数`)
    : dim;
  const attr = (v: Vec3): string => {
    if (v.length !== 3 || !v.every(finite)) fail(`${code} 孔起终点必须是三维有限数`);
    return v.map(num3).join(' ');
  };
  const isCuted = h.isCuted ?? 0;
  if (isCuted !== 0 && isCuted !== -1) fail(`${code} IsCuted 只允许 0 或 -1`);
  // 槽与孔分别采用各自的字段集合及序列。
  return isSlot
    ? `        <${h.kind} Face="${h.face}" End="${attr(h.end)}" Width="${scalar(size)}"` +
      ` Start="${attr(h.start)}" Name="${esc(h.name ?? '')}" IsCuted="${isCuted}"/>`
    : `        <${h.kind} Name="${esc(h.name ?? '')}" Face="${h.face}" Start="${attr(h.start)}"` +
      ` Diameter="${scalar(size)}" IsCuted="${isCuted}" End="${attr(h.end)}"/>`;
}

function planeXml(b: BanBoardSpec, meta: Required<BanDocumentMeta>): string {
  const points = b.outline.length ? [...b.outline] : fail(`${b.code} 缺轮廓`);
  if (points.length < 3) fail(`${b.code} 轮廓至少 3 点`);
  const first = points[0]!, last = points[points.length - 1]!;
  const closed = first.every((v, i) => Math.abs(v - last[i]!) <= 1e-9);
  if (!closed) points.push(first);
  const outline = points.map(p => {
    if (p.length !== 3 || !p.every(finite)) fail(`${b.code} 轮廓点必须是三维有限数`);
    return `            <Point Value="${p.map(num3).join(' ')}"/>`;
  }).join('\n');
  const holes = b.holes.map(h => holeElement(h, b.code)).join('\n');
  return [
    `    <Plane ${boardAttrs(b, meta)}>`,
    '        <Outline>', outline, '        </Outline>',
    ...(holes ? [holes] : []),
    '    </Plane>',
  ].join('\n');
}

/**
 * 一份 BAN 文件 = 一块板。
 * 多板请用 `banFilesFor`，它会按板号生成多个文件名。
 */
export function writeBan(board: BanBoardSpec, meta: BanDocumentMeta = {}): string {
  const resolved: Required<BanDocumentMeta> = {
    time: meta.time ?? new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/-/g, '/'),
    version: meta.version ?? '3.0',
    sourceType: meta.sourceType ?? 'DESIGNER_XML',
  };
  const head = `<MicroDrawBan_XML Version="${esc(resolved.version)}" Time="${esc(resolved.time)}"` +
    ` SourceType="${esc(resolved.sourceType)}" Source="">`;
  return [head, planeXml(board, resolved), '</MicroDrawBan_XML>', ''].join('\n');
}

/** 一板一文件；文件名用板号（= 扫码要对应的程序号）。板号必须唯一。 */
export function banFilesFor(boards: BanBoardSpec[], meta: BanDocumentMeta = {}): { fileName: string; xml: string }[] {
  if (!boards.length) fail('至少要有一块板');
  const seen = new Set<string>();
  const names = new Map<string, { code: string; fileName: string }>();
  return boards.map(board => {
    if (!board.code) fail('板号不能为空');
    if (seen.has(board.code)) fail(`板号重复：${board.code}（每块板必须唯一，扫码靠它对应程序）`);
    seen.add(board.code);
    // 文件名只做安全替换，绝不因板号形态拒绝导出，也不做路径穿越
    // 先 NFC 规范化再安全化：否则 `e` + 组合重音（U+0301）会被当成非法字符换成 `_`，
    // 与合成式 `é` 变成两个不同文件名，反而绕过了冲突检查。
    const safe = board.code.normalize('NFC').replace(/[^\p{L}\p{N}_.-]/gu, '_');
    if (!safe || safe.includes('..') || safe.startsWith('.')) fail(`板号无法安全转成文件名：${board.code}`);
    const fileName = `${safe}.ban`;
    // 板号唯一还不够：`C/A` 与 `C_A` 安全化后都变成 `C_A.ban`。
    // 而且 macOS/Windows 的默认文件系统**不区分大小写**，`C_A.ban` 与 `c_a.ban` 实际是同一个文件；
    // Unicode 也有等价形式（NFC/NFD）。所以按「规范化 + case-fold」后的键去重（GPT 复验 N5）。
    const key = fileName.normalize('NFC').toLowerCase();
    const prev = names.get(key);
    if (prev !== undefined)
      fail(`板号安全化后文件名冲突：${board.code} 与 ${prev.code} 在目标文件系统上是同一个文件 ` +
        `（${prev.fileName} / ${fileName}，大小写或 Unicode 等价），会互相覆盖`);
    names.set(key, { code: board.code, fileName });
    return { fileName, xml: writeBan(board, meta) };
  });
}
