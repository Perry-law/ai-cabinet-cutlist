import { createHash } from 'node:crypto';
import { identityIndex, type JobIdentity } from './job-identity';
import { ncFileName, renderSheetNc, type NcSheetInput } from './nc-export';
import { NcCoordinatesSchema, type NcMachineFrame } from './nc-machine-frame';

export interface NcIdentityPart {
  block: number;
  srcId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotated: boolean | null;
  machineCode: string | null;
  banFile: string | null;
}

export interface NcIdentitySheet {
  sheet: number;
  ncFile: string;
  ncSha256: string;
  material: string;
  thickness: number;
  board: { L: number; W: number };
  machineFrame?: NcMachineFrame;
  parts: NcIdentityPart[];
}

export interface NcIdentity {
  format: 'dsh-nc-identity-v1';
  sheets: NcIdentitySheet[];
}

export function assertNcIdentity(value: unknown): NcIdentity {
  const fail = (message: string): never => { throw new Error(`NC_IDENTITY_INVALID：${message}`); };
  if (!value || typeof value !== 'object') fail('映射不是对象');
  const identity = value as NcIdentity;
  if (identity.format !== 'dsh-nc-identity-v1' || !Array.isArray(identity.sheets) || !identity.sheets.length)
    fail('格式或sheets不合法');
  const files = new Set<string>(), sources = new Set<string>(), sheetIds = new Set<number>();
  for (const sheet of identity.sheets) {
    if (!sheet || !Number.isSafeInteger(sheet.sheet) || sheet.sheet <= 0 || sheetIds.has(sheet.sheet)) fail('大板序号缺失/重复');
    sheetIds.add(sheet.sheet);
    if (typeof sheet.ncFile !== 'string' || !/^nc\/[^/\\]+\.nc$/.test(sheet.ncFile) || sheet.ncFile.includes('..') || files.has(sheet.ncFile))
      fail('NC路径缺失/重复或越界');
    files.add(sheet.ncFile);
    if (typeof sheet.ncSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sheet.ncSha256)) fail('NC hash不合法');
    if (typeof sheet.material !== 'string' || !Number.isFinite(sheet.thickness) || sheet.thickness <= 0 ||
      !sheet.board || !Number.isFinite(sheet.board.L) || !Number.isFinite(sheet.board.W) || sheet.board.L <= 0 || sheet.board.W <= 0)
      fail('材质/板厚/板幅不合法');
    const origin = sheet.machineFrame?.stockOrigin ?? { x: 0, y: 0 };
    if (sheet.machineFrame && (!NcCoordinatesSchema.safeParse(sheet.machineFrame.coordinates).success ||
      !sheet.machineFrame.profileId || !/^[a-f0-9]{64}$/.test(sheet.machineFrame.profileSha256) ||
      !sheet.machineFrame.stockOrigin || ![origin.x, origin.y].every(Number.isFinite)))
      fail('机床坐标配置或板材参考点无效');
    if (!Array.isArray(sheet.parts) || !sheet.parts.length) fail(`大板${sheet.sheet}缺刀路块`);
    for (const [index, part] of sheet.parts.entries()) {
      if (!part || part.block !== index + 1 || typeof part.srcId !== 'string' || !part.srcId || sources.has(part.srcId))
        fail('刀路块序号或物理srcId不合法/重复');
      sources.add(part.srcId);
      if (![part.x, part.y, part.w, part.h].every(Number.isFinite) || part.x < origin.x - 1e-9 || part.y < origin.y - 1e-9 || part.w <= 0 || part.h <= 0 ||
        (sheet.machineFrame && (part.x + part.w > origin.x + sheet.board.L + 1e-9 ||
          part.y + part.h > origin.y + sheet.board.W + 1e-9)))
        fail('刀路块坐标/尺寸不合法');
      if (part.rotated !== null && typeof part.rotated !== 'boolean') fail('rotated不合法');
      if (part.machineCode === null || part.banFile === null) {
        if (part.machineCode !== null || part.banFile !== null) fail('机床板号与BAN链接必须同时为null');
      } else if (typeof part.machineCode !== 'string' || !/^[0-9]{17}$/.test(part.machineCode) ||
        part.banFile !== `ban/${part.machineCode}.ban`) fail('机床板号与BAN链接不合法');
    }
  }
  return identity;
}

export function buildNcIdentity(sheets: readonly NcSheetInput[], options: {
  toolDiameter: number;
  identity?: JobIdentity;
  ncTexts?: readonly string[];
}): NcIdentity {
  if (options.ncTexts && options.ncTexts.length !== sheets.length) throw new Error('NC_IDENTITY：已渲染文本与大板数量不符');
  const identities = options.identity ? identityIndex(options.identity) : undefined;
  const seen = new Set<string>();
  const result: NcIdentity = { format: 'dsh-nc-identity-v1', sheets: sheets.map((sheet, sheetIndex) => {
    const name = ncFileName(sheet.index, sheet.thickness, sheet.material);
    const nc = options.ncTexts?.[sheetIndex] ?? renderSheetNc(sheet, { toolDiameter: options.toolDiameter });
    return { sheet: sheet.index, ncFile: 'nc/' + name,
      ncSha256: createHash('sha256').update(nc).digest('hex'), material: sheet.material,
      thickness: sheet.thickness, board: { ...sheet.board },
      ...(sheet.machineFrame ? { machineFrame: sheet.machineFrame } : {}), parts: sheet.parts.map((part, index) => {
        if (typeof part.srcId !== 'string' || !part.srcId) throw new Error('NC_IDENTITY：刀路块缺物理srcId');
        if (seen.has(part.srcId)) throw new Error(`NC_IDENTITY：物理srcId重复：${part.srcId}`);
        seen.add(part.srcId);
        const entry = identities?.get(part.srcId);
        if (identities && !entry) throw new Error(`NC_IDENTITY：排样含未知来源板：${part.srcId}`);
        return { block: index + 1, srcId: part.srcId, x: part.x, y: part.y, w: part.w, h: part.h,
          rotated: part.rotated ?? null, machineCode: entry?.machineCode ?? null,
          banFile: entry ? `ban/${entry.machineCode}.ban` : null };
      }) };
  }) };
  const missing = identities ? [...identities.keys()].filter(srcId => !seen.has(srcId)) : [];
  if (missing.length) throw new Error(`NC_IDENTITY：排样缺少来源板：${missing.join('、')}`);
  return assertNcIdentity(result);
}
