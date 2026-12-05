import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { buildCutlist, toCsv, toCsvForNesting } from '../adapter/exporter';
import { runPreflight } from '../adapter/preflight';
import type { PreflightIssue, PreflightReport } from '../core/preflight';
import { loadModuleDir } from '../core/module';
import type { NestSettings } from '../core/store';
import type { Session } from './session';
import type { AppPaths } from './app-paths';
import { ChildTaskError, runChildTask } from './task-runner';
import { pythonEntryArguments } from '../adapter/python-runtime';

// spec §6.2：POST /api/nest 的响应形状（UI 排样视图 T8 只消费这个形状）
export interface NestPlacement {
  srcId: string; panelId: string; cabinetId: string; name: string;
  x: number; y: number; w: number; h: number;
  rotated: boolean; grain: string;
}
export interface NestSheet { index: number; placements: NestPlacement[]; }
export interface NestGroup {
  material: string; thickness: number;
  sheets: NestSheet[]; sheetCount: number; utilization: number;
}
export interface NestResult {
  /** 排样结果格式版本。旧结果没有该项，NC 导出会拒（GPT 复核 R1）。 */
  nestFormat: 2;
  /** 尺寸基准：`cut-size` = placement 是开料尺寸（已扣封边）。旧结果按成品，不能直接用。 */
  basis: 'cut-size';
  projectRevision: number;              // 排样时的项目版本；UI 比对当前 revision，不符标「已过期」
  cutlistHash: string;                  // 料单指纹（CSV sha256）
  moduleDeps: Record<string, { version: number; hash: string }>;
  sheet: { L: number; W: number };
  params: Pick<NestSettings, 'partGap' | 'cutterDiameter' | 'stockTrim' | 'seed'>; // 实际设置，刀径不参与矩形件间距计算
  groups: NestGroup[];
  /** 出单前自检的 warning（非空才附；error 走 error.preflight，不进这里） */
  preflightWarnings?: PreflightIssue[];
}
export type NestErrorCode =
  | 'NO_DSH_TOOLS' | 'NO_PYTHON' | 'NEST_TIMEOUT' | 'NEST_FAILED' | 'BAD_NEST_OUTPUT'
  | 'BAD_PARAMS' | 'CUTLIST_FAILED' | 'PREFLIGHT_FAILED' | 'NEST_CANCELLED';
export interface NestError { error: { code: NestErrorCode; message: string; preflight?: PreflightReport } }

export interface NestDeps {  // 可注入依赖：测试用来模拟 Python 缺失/超时/坏输出
  python: string;
  adapterPath: string;
  dshToolsDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  pythonSitePackagesDir?: string;
}

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const sourcePython = (): string => {
  const configured = process.env.DSH_PYTHON ?? process.env.DSH_NEST_PYTHON ?? process.env.DSH_IMPORT_PYTHON;
  if (configured?.trim()) return configured.trim();
  const localVenv = join(SOURCE_ROOT, '.venv', 'bin', 'python');
  return existsSync(localVenv) ? localVenv : 'python3';
};

const defaultDeps = (): NestDeps => {
  const bundledTools = join(SOURCE_ROOT, 'pytools');
  return {
    python: sourcePython(),
    adapterPath: join(SOURCE_ROOT, 'adapter', 'nest_from_modeler.py'),
    dshToolsDir: process.env.DSH_TOOLS_DIR
      ?? (existsSync(join(bundledTools, 'nest_sheets.py')) ? bundledTools : bundledTools),
    timeoutMs: 60_000,
  };
};

export function nestDepsFromAppPaths(paths: AppPaths): Omit<NestDeps, 'signal'> {
  return {
    python: paths.pythonExe,
    adapterPath: paths.nestAdapterFile,
    dshToolsDir: paths.nestToolsDir,
    timeoutMs: 60_000,
    pythonSitePackagesDir: paths.pythonSitePackagesDir,
  };
}

// 与项目存档 nestSettings 同域（spec §6.1：全部有限数 + 合法域校验）
const overrideSchema = z.object({
  partGap: z.number().finite().positive(),
  cutterDiameter: z.number().finite().positive(),
  stockTrim: z.number().finite().nonnegative(),
  edgeTrim: z.object({ F: z.number().finite().nonnegative(), B: z.number().finite().nonnegative(),
    L: z.number().finite().nonnegative(), R: z.number().finite().nonnegative() }).strict(),
  sheetL: z.number().finite().positive(),
  sheetW: z.number().finite().positive(),
  seed: z.number().int(),
}).partial().strict();

const PlacementSchema = z.object({
  srcId: z.string(), panelId: z.string(), cabinetId: z.string(), name: z.string(),
  x: z.number().finite(), y: z.number().finite(), w: z.number().finite(), h: z.number().finite(),
  rotated: z.boolean(), grain: z.string(),
});
const AdapterJsonSchema = z.object({
  groups: z.array(z.object({
    material: z.string(), thickness: z.number().finite(),
    sheets: z.array(z.object({
      index: z.number().int(), placements: z.array(PlacementSchema),
    })),
    sheetCount: z.number().int().nonnegative(), utilization: z.number().finite(),
  })),
});

export async function runNest(
  session: Session,
  override: Partial<NestSettings> = {},
  depsIn: Partial<NestDeps> = {},
): Promise<NestResult | NestError> {
  const deps = { ...defaultDeps(), ...depsIn };
  const parsed = overrideSchema.safeParse(override);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { error: { code: 'BAD_PARAMS', message: `排样参数越界：${issue.path.join('.')}: ${issue.message}` } };
  }
  // 生效参数 = 状态内设置 + 一次性覆盖（覆盖不进状态、不推进 revision，spec §6.1）
  const ns = session.view().nestSettings;
  const clean = Object.fromEntries(Object.entries(parsed.data).filter(([, val]) => val !== undefined));
  const params: NestSettings = { ...ns, ...clean };

  if (!existsSync(deps.adapterPath) || !existsSync(join(deps.dshToolsDir, 'nest_sheets.py')))
    return { error: { code: 'NO_DSH_TOOLS',
      message: `排样工具缺失：适配器 ${deps.adapterPath} 或 DSH 工具目录 ${deps.dshToolsDir} 不存在` } };

  // 使用完整不可变快照：view不是存档，重建会漏掉逐板封边等生产覆盖字段。
  // F1：先快照 revision，排样结果对应的是这份料单，异步窗口内的改参不得抬版本号
  const rev = session.revision;
  const state = session.snapshot();
  const v = session.view();
  const modules = loadModuleDir(session.modulesDir);
  let cutlistCsv: string;  // 用户看到的料单（成品尺寸）——指纹用它，契约不变
  let nestCsv: string;     // 真正喂给排样的（开料尺寸）
  try {
    const panels = buildCutlist(state, modules, session.rulesContext());
    cutlistCsv = toCsv(panels);
    // 排样要摆的是**开料尺寸**（成品 − 封边扣减）；用户看的 cutlist.csv 仍是成品。
    nestCsv = toCsvForNesting(panels, v.edgebandThick);
  } catch (e) {
    return { error: { code: 'CUTLIST_FAILED', message: (e as Error).message } };
  }

  // 出单前自检（Q7）：params 就是 :110 那份 {...ns, ...clean} 合并结果，同一变量传入，
  // 不另造合并——报告快照里的 nestSettings 即本次排样真正生效的值。
  const report = runPreflight({ target: 'nest', state, modules, context: session.rulesContext(),
    revision: rev, effectiveNestSettings: params, candidates: { cutlistCsv } });
  if (!report.ok)
    return { error: { code: 'PREFLIGHT_FAILED', message: '出单前自检未通过', preflight: report } };

  const moduleDeps: NestResult['moduleDeps'] = {};
  for (const c of v.cabinets)
    moduleDeps[c.moduleId] = { version: c.moduleVersion, hash: c.moduleHash };

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-nest-'));
  const tmp = join(tmpDir, 'parts.csv');
  const args = pythonEntryArguments(deps.adapterPath, ['--json-placements', tmp,
    '--part-gap', String(params.partGap), '--stock-trim', String(params.stockTrim),
    '--sheet', `${params.sheetL}x${params.sheetW}`, '--seed', String(params.seed)], deps.pythonSitePackagesDir);
  let stdout: string;
  try {
    writeFileSync(tmp, nestCsv, 'utf8');
    const task = await runChildTask({
      command: deps.python,
      args,
      cwd: tmpDir,
      env: { DSH_TOOLS_DIR: deps.dshToolsDir },
      timeoutMs: deps.timeoutMs,
      ...(deps.signal ? { signal: deps.signal } : {}),
      maxStdoutBytes: 1024 * 1024,
    });
    stdout = task.stdout.toString('utf8');
  } catch (e) {
    if (e instanceof ChildTaskError) {
      if (e.kind === 'spawn' && e.sourceError?.code === 'ENOENT')
        return { error: { code: 'NO_PYTHON', message: `找不到 Python 解释器：${deps.python}（排样不可用，建模/导出不受影响）` } };
      if (e.kind === 'timeout')
        return { error: { code: 'NEST_TIMEOUT', message: `排样超时（>${deps.timeoutMs}ms）` } };
      if (e.kind === 'aborted')
        return { error: { code: 'NEST_CANCELLED', message: '排样已取消，未发布结果' } };
      if (e.kind === 'output-limit')
        return { error: { code: 'BAD_NEST_OUTPUT', message: e.message } };
      const stderr = e.result.stderr.toString('utf8').trim();
      return { error: { code: 'NEST_FAILED', message: `排样子进程失败：${stderr || e.message}` } };
    }
    return { error: { code: 'NEST_FAILED', message: `排样子进程失败：${(e as Error).message}` } };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  let data: unknown;
  try { data = JSON.parse(stdout); }
  catch { return { error: { code: 'BAD_NEST_OUTPUT', message: `适配器输出不是合法 JSON：${stdout.slice(0, 200)}` } }; }
  const checked = AdapterJsonSchema.safeParse(data);
  if (!checked.success)
    return { error: { code: 'BAD_NEST_OUTPUT', message: `适配器输出形状不符 §6.2：${checked.error.issues[0]!.path.join('.')} ${checked.error.issues[0]!.message}` } };

  const result: NestResult = {
    projectRevision: rev,
    nestFormat: 2,
    basis: 'cut-size',
    cutlistHash: createHash('sha256').update(cutlistCsv).digest('hex'),
    moduleDeps,
    sheet: { L: params.sheetL, W: params.sheetW },
    params: { partGap: params.partGap, cutterDiameter: params.cutterDiameter, stockTrim: params.stockTrim, seed: params.seed },
    groups: checked.data.groups,
    ...(report.warnings.length ? { preflightWarnings: report.warnings } : {}),
  };
  session.nestResult = { revision: rev, data: result };
  return result;
}
