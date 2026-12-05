// 开料 NC 落盘：排样结果 → `<板序号>_<板厚>_<材质>_Z.nc`
//
//
// 坐标口径（最容易错的一条）：
//   排样给的是**开料尺寸**；NC 要写的是**刀心路径** = 开料每边外扩刀半径。
//   直接拿开料尺寸当刀心路径，切出来的件会小 6mm（每边 3mm）。见 pathRect()。
//
// 生产闸（GPT 复核 R1/R2/R7）：
//   R1 排样必须带基准与版本，且逐件核对料单（panelId/材质/厚度/数量/开料尺寸），
//      任何不认识的件、缺件、多件、旧基准一律拒 —— 不能「选错文件也照样出机台文件」。
//   R2 板幅与刀具净距要查：刀心不得超出板幅；两条刀心路径不得相交（相交 = 刀扫进邻件）。
//   R7 整包事务：先写同级 staging，成功后一次性切换；目标目录非空默认拒绝。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NC, pathRect, writeNc, type NcCutOptions, type NcPart } from './nc-writer';
import { assertNcIdentity, buildNcIdentity } from './nc-identity';
import type { JobIdentity } from './job-identity';
import type { NestLike } from './nest-contract';
import { mapNcRect, NcCoordinatesSchema,
  type NcMachineFrame } from './nc-machine-frame';
export { NEST_FORMAT, NEST_BASIS, quantize3, assertNestMatchesProject, expectedFromCutlist } from './nest-contract';
export type { NestLike, ExpectedPart } from './nest-contract';

export interface NcSheetPart { srcId?: string; rotated?: boolean; x: number; y: number; w: number; h: number }

/** 一张大板的最小输入（结构类型，不反向依赖 server 层）。 */
export interface NcSheetInput {
  /** 板序号，从 1 起；文件名补零到 3 位。 */
  index: number;
  /** 板厚 mm，决定 Z 三层高度。 */
  thickness: number;
  /** 材质串（色号若没拆成独立字段，就一起并在这段里，见 ncFileName）。 */
  material: string;
  /** 大板幅面（mm）。**必填**——没有板幅就无法查件是否出板（GPT 复验 N3）。 */
  board: { L: number; W: number };
  /** 机床配置缺席时，坐标沿旧版排样轴输出，仅作历史候选。 */
  machineFrame?: NcMachineFrame;
  /** 件在板上的开料矩形。配置了机床坐标时为机床工件坐标。 */
  parts: NcSheetPart[];
}

/** 从排样响应抽取。板幅取自 `nest.sheet`，用于 R2 的板幅检查。 */
export function sheetsFromNest(nest: NestLike, machine?: Omit<NcMachineFrame, 'stockOrigin'>): NcSheetInput[] {
  const b = nest.sheet;
  if (!b || !Number.isFinite(b.L) || !Number.isFinite(b.W) || b.L <= 0 || b.W <= 0)
    throw new Error('排样结果缺合法板幅（sheet.L / sheet.W）：拒绝出机台文件');
  const coordinates = machine ? NcCoordinatesSchema.parse(machine.coordinates) : undefined;
  const stock = coordinates ? mapNcRect({ x: 0, y: 0, w: b.L, h: b.W }, coordinates)
    : { x: 0, y: 0, w: b.L, h: b.W };
  const frame = machine && coordinates ? { ...machine, coordinates, stockOrigin: { x: stock.x, y: stock.y } } : undefined;
  const out: NcSheetInput[] = [];
  for (const g of nest.groups) {
    for (const s of g.sheets) {
      out.push({
        index: out.length + 1,
        thickness: g.thickness,
        material: g.material,
        board: { L: stock.w, W: stock.h },
        ...(frame ? { machineFrame: frame } : {}),
        parts: s.placements.map(p => ({
          ...(p.srcId !== undefined ? { srcId: p.srcId } : {}),
          ...(p.rotated !== undefined ? { rotated: p.rotated } : {}),
          ...(coordinates ? mapNcRect(p, coordinates) : { x: p.x, y: p.y, w: p.w, h: p.h }),
        })),
      });
    }
  }
  return out;
}

/** 文件名里不能出现的字符一律换成 `-`（材质常带空格、斜杠、全角符号）。 */
const safeName = (s: string): string =>
  s.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || '未命名';

/**
 * `001_18_DemoBoard_Z.nc`
 *
 * 已知偏差：真实文件名把**材质**与**色号**分成两段（`DemoBoard` + `DemoFinish`），
 * 我们模型里的 `material` 是拼好的一段（如 `DemoBoard-Finish`），拆不出来。
 */
export function ncFileName(index: number, thickness: number, material: string, suffix = 'Z'): string {
  if (!Number.isSafeInteger(index) || index <= 0) throw new Error(`板序号必须为正整数（收到 ${index}）`);
  if (!Number.isFinite(thickness) || thickness <= 0) throw new Error(`板厚必须为正有限数（收到 ${thickness}）`);
  return `${String(index).padStart(3, '0')}_${thickness}_${safeName(material)}_${suffix}.nc`;
}

/**
 */
export function assertNcOutputDir(dir: string): string {
  if (!dir || !dir.trim()) throw new Error('NC 输出目录必须显式指定（不要写到上机目录）');
  if (/(^|\/)machine-live(\/|$)/.test(dir.replace(/\\/g, '/')))
    throw new Error(`拒绝写入车间上机目录：${dir}（NC 草稿只能写在 job 包内）`);
  return dir;
}

export interface NcOptions {
  toolDiameter?: number;
  cut?: Omit<NcCutOptions, 'thickness'>;
}

/** 两条刀心路径是否相交；贴边（间隙 0）不算——那正好是一刀切两件。 */
const overlaps = (a: NcPart, b: NcPart): boolean =>
  a.x + a.w > b.x + 1e-9 && b.x + b.w > a.x + 1e-9 &&
  a.y + a.h > b.y + 1e-9 && b.y + b.h > a.y + 1e-9;

/**
 * 单张板渲染（不落盘），测试与预览共用。
 *
 * 三道闸（R2）：
 *   1. 刀心不得为负（板边余量不足刀半径）；
 *   2. 刀心不得超出板幅（上/右也查，不能只挡左/下）；
 *   3. 任意两条刀心路径不得相交 —— 相交等于刀扫进邻件。当前只出全外轮廓，
 *      还没有共边切割算法，所以「件排得下」不等于「刀扫得到」。
 */
export function renderSheetNc(sheet: NcSheetInput, options: NcOptions = {}): string {
  if (!sheet.parts.length) throw new Error('空板不生成 NC');
  const d = options.toolDiameter ?? NC.toolDiameter;
  if (!Number.isFinite(d) || d <= 0) throw new Error(`刀径必须为正有限数（收到 ${d}）`);
  const board = sheet.board;
  if (!board || !Number.isFinite(board.L) || !Number.isFinite(board.W) || board.L <= 0 || board.W <= 0)
    throw new Error('缺合法板幅（board.L / board.W 必须为正有限数）：拒绝出机台文件');
  const origin = sheet.machineFrame?.stockOrigin ?? { x: 0, y: 0 };
  const paths: NcPart[] = sheet.parts.map(p => pathRect(p, d));
  for (const [i, p] of paths.entries()) {
    if (p.x < origin.x - 1e-9 || p.y < origin.y - 1e-9)
      throw new Error(`第 ${i + 1} 件刀心坐标为负（${p.x}, ${p.y}）：排样离板边不足刀半径 ${d / 2}mm，先调大下料边距`);
    if (p.x + p.w > origin.x + board.L + 1e-9 || p.y + p.h > origin.y + board.W + 1e-9)
      throw new Error(`第 ${i + 1} 件刀心超出板幅（到 ${p.x + p.w}×${p.y + p.h}，板 ${board.L}×${board.W}）：` +
        '排样与料单的板幅不一致，先把板幅对上');
  }
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      if (overlaps(paths[i]!, paths[j]!))
        throw new Error(`第 ${i + 1} 件与第 ${j + 1} 件的刀心路径相交：件间净距不足刀径 ${d}mm，` +
          '当前没有共边切割，刀会扫进邻件');
    }
  }
  return writeNc(paths, { ...options.cut, thickness: sheet.thickness });
}

export interface NcDraftResult {
  dir: string;
  files: string[];
  identityFile?: 'nc-identity.json';
  identitySha256?: string;
  warnings?: string[];
}

export interface WriteNcOptions extends Omit<NcOptions, 'toolDiameter'> {
  /** 刀径必须显式给：落盘是生产动作，不许用默认值顶替未知工艺（GPT 复验 N3）。 */
  toolDiameter: number;
  /** 目标 `nc/` 已存在且非空时必须显式给 true，否则拒绝（避免旧板残留冒充本轮结果）。 */
  replace?: boolean;
  /** 与 NC 同目录、同事务发布身份映射；生产 CLI 必须开启。 */
  identity?: { include: true; jobIdentity?: JobIdentity };
  /** 注入点：故障注入测试用（不传就是真实 fs）。 */
  deps?: {
    rename?: typeof renameSync;
    remove?: typeof rmSync;
    read?: typeof readFileSync;
    write?: typeof writeFileSync;
  };
}

const isNonEmpty = (dir: string): boolean => {
  try { return readdirSync(dir).length > 0; } catch { return false; }
};

const isCompleteNcBundle = (dir: string): boolean => {
  try {
    const names = readdirSync(dir).sort();
    const ncNames = names.filter(name => name.endsWith('.nc'));
    if (!ncNames.length || names.some(name => name !== 'nc-identity.json' && !name.endsWith('.nc')) ||
      !names.includes('nc-identity.json')) return false;
    const identity = assertNcIdentity(JSON.parse(readFileSync(join(dir, 'nc-identity.json'), 'utf8')));
    if (identity.sheets.length !== ncNames.length) return false;
    const referenced = new Set<string>();
    for (const sheet of identity.sheets) {
      if (!sheet.ncFile.startsWith('nc/') || sheet.ncFile.includes('..') || sheet.ncFile.slice(3).includes('/')) return false;
      const name = sheet.ncFile.slice(3);
      if (!ncNames.includes(name) || referenced.has(name)) return false;
      referenced.add(name);
      const actual = readFileSync(join(dir, name));
      if (createHash('sha256').update(actual).digest('hex') !== sheet.ncSha256) return false;
    }
    return true;
  } catch { return false; }
};

const recoverInterruptedNc = (dir: string, target: string, rename: typeof renameSync): void => {
  if (existsSync(target)) return;
  const oldNames = readdirSync(dir).filter(name => name.startsWith('.nc-old-')).sort();
  if (!oldNames.length) return;
  if (oldNames.length !== 1) throw new Error('NC_RECOVERY_AMBIGUOUS：存在多份旧NC包，拒绝按时间戳自动选择');
  const old = join(dir, oldNames[0]!);
  if (!isCompleteNcBundle(old))
    throw new Error(`NC_RECOVERY_INVALID：旧包缺映射、含额外文件或实际hash不符，需人工核对：${old}`);
  rename(old, target);
};

/**
 * 逐板写 `<dir>/nc/<文件名>`。
 *
 * 事务（R7）：先写同级 staging 目录，整批成功后先把它 rename 成目标；
 * 目标已存在时先把旧目录改名，再切换，最后删旧。任一步失败，目标保持原样。
 */
export function writeNcDrafts(dir: string, sheets: NcSheetInput[], options: WriteNcOptions): NcDraftResult {
  assertNcOutputDir(dir);
  if (!sheets.length) throw new Error('没有可开料的板，拒绝生成空 NC 包');
  const rendered: { name: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const sheet of sheets) {
    const name = ncFileName(sheet.index, sheet.thickness, sheet.material);
    if (seen.has(name)) throw new Error(`NC 文件名重复：${name}`);
    seen.add(name);
    rendered.push({ name, text: renderSheetNc(sheet, options) });
  }
  const identity = options.identity?.include ? buildNcIdentity(sheets, {
    toolDiameter: options.toolDiameter,
    ncTexts: rendered.map(part => part.text),
    ...(options.identity.jobIdentity ? { identity: options.identity.jobIdentity } : {}),
  }) : undefined;
  const identityText = identity ? JSON.stringify(identity, null, 2) + '\n' : undefined;

  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'nc');
  const rename = options.deps?.rename ?? renameSync;
  recoverInterruptedNc(dir, target, rename);
  if (isNonEmpty(target) && options.replace !== true)
    throw new Error(`目标 ${target} 已存在且非空：先清空或加 --replace（避免旧板残留冒充本轮结果）`);

  const remove = options.deps?.remove ?? rmSync;
  const read = options.deps?.read ?? readFileSync;
  const write = options.deps?.write ?? writeFileSync;
  const stamp = `${process.pid}-${Date.now()}`;
  const staging = join(dir, `.nc-staging-${stamp}`);
  const old = join(dir, `.nc-old-${stamp}`);
  let movedOld = false;
  let identitySha256: string | undefined;
  mkdirSync(staging, { recursive: true });
  try {
    for (const { name, text } of rendered) write(join(staging, name), text, 'utf8');
    if (identity && identityText) {
      write(join(staging, 'nc-identity.json'), identityText, 'utf8');
      const actualNames = readdirSync(staging).sort();
      const expectedNames = [...seen, 'nc-identity.json'].sort();
      if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames))
        throw new Error('NC_IDENTITY_READBACK_FAILED：NC与映射文件集合不符');
      for (const [index, { name, text }] of rendered.entries()) {
        const actual = read(join(staging, name));
        if (actual.toString('utf8') !== text)
          throw new Error(`ARTIFACT_READBACK_FAILED：nc/${name}落盘字节不符`);
        const actualHash = createHash('sha256').update(actual).digest('hex');
        if (actualHash !== identity.sheets[index]!.ncSha256)
          throw new Error(`NC_IDENTITY_READBACK_FAILED：nc/${name}实际hash与映射不符`);
      }
      const actualIdentity = read(join(staging, 'nc-identity.json'));
      if (actualIdentity.toString('utf8') !== identityText)
        throw new Error('NC_IDENTITY_READBACK_FAILED：映射落盘字节不符');
      const parsedIdentity = assertNcIdentity(JSON.parse(actualIdentity.toString('utf8')));
      if (JSON.stringify(parsedIdentity) !== JSON.stringify(identity))
        throw new Error('NC_IDENTITY_READBACK_FAILED：映射语义读回不符');
      identitySha256 = createHash('sha256').update(actualIdentity).digest('hex');
    }
    if (isNonEmpty(target)) { rename(target, old); movedOld = true; }
    rename(staging, target);
  } catch (error) {
    let cleanupError: unknown;
    try { remove(staging, { recursive: true, force: true }); } catch (cleanup) { cleanupError = cleanup; }
    // 清理失败不得跳过旧包恢复。
    if (movedOld) {
      try { rename(old, target); }
      catch (restoreError) {
        throw new Error(`发布失败且旧包恢复失败：${(error as Error).message}；` +
          `旧包仍在 ${old}，请手工改回 ${target}（${(restoreError as Error).message}）` +
          (cleanupError ? `；staging清理也失败：${(cleanupError as Error).message}` : ''));
      }
    }
    if (cleanupError)
      throw new Error(`发布失败：${(error as Error).message}；staging清理失败：${(cleanupError as Error).message}`);
    throw error;
  }
  const warnings: string[] = [];
  if (movedOld) {
    try { remove(old, { recursive: true, force: true }); }
    catch (error) { warnings.push(`新包已发布，但旧包清理失败；恢复副本保留在 ${old}：${(error as Error).message}`); }
  }
  return { dir: target, files: rendered.map(r => r.name),
    ...(identity ? { identityFile: 'nc-identity.json' as const, identitySha256: identitySha256! } : {}),
    ...(warnings.length ? { warnings } : {}) };
}
