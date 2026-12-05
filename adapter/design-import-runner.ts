import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDesignReview, type DesignReview } from './design-import';
import { ChildTaskError, runChildTask } from './child-task';
import { pythonEntryArguments } from './python-runtime';

export const MAX_DESIGN_BYTES = 64 * 1024 * 1024;
export class DesignImportError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'DesignImportError';
  }
}

export interface InspectOptions {
  unit?: 'mm' | 'cm' | 'm' | 'inch';
  python?: string;
  readerPath?: string;
  pythonSitePackagesDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Shared by browser upload and CLI; uses argv, a private temp file, and one bounded child process. */
export async function inspectDesignFile(
  data: Uint8Array,
  name: string,
  options: InspectOptions = {},
): Promise<DesignReview> {
  if (!name || name.length > 240 || /[\\/\x00-\x1f]/.test(name))
    throw new DesignImportError('BAD_NAME', '文件名不合法');
  const ext = extname(name).toLowerCase();
  if (ext === '.dwg')
    throw new DesignImportError('DWG_CONVERTER_REQUIRED', 'DWG转换器尚未接入，请先提供DXF');
  if (!['.skp', '.dxf'].includes(ext))
    throw new DesignImportError('UNSUPPORTED_FORMAT', '仅支持SKP/DXF文件');
  if (!data.byteLength || data.byteLength > MAX_DESIGN_BYTES)
    throw new DesignImportError('FILE_LIMIT', '文件为空或超过64MiB');

  const dir = await mkdtemp(join(tmpdir(), 'dsh-design-import-'));
  try {
    const file = join(dir, `input${ext}`);
    await writeFile(file, data);
    const python = options.python ?? process.env.DSH_IMPORT_PYTHON
      ?? 'python3';
    const script = options.readerPath
      ?? fileURLToPath(new URL('../tools/cad_import/reader.py', import.meta.url));
    const args = pythonEntryArguments(script, [file, ...(options.unit ? [options.unit] : [])], options.pythonSitePackagesDir);
    let text: string;
    try {
      const result = await runChildTask({
        command: python,
        args,
        cwd: resolve(dir),
        env: { PYTHONNOUSERSITE: '1', PYTHONPATH: '' },
        timeoutMs: options.timeoutMs ?? 60_000,
        ...(options.signal ? { signal: options.signal } : {}),
        maxStdoutBytes: 160 * 1024 * 1024,
        maxStderrBytes: 4000,
        allowNonZeroExit: true,
      });
      text = result.stdout.toString('utf8');
    } catch (error) {
      if (!(error instanceof ChildTaskError))
        throw new DesignImportError('PARSE_FAILED', `解析进程失败：${error instanceof Error ? error.message : String(error)}`);
      if (error.kind === 'timeout')
        throw new DesignImportError('PARSE_TIMEOUT', '解析超时，未生成不完整草稿');
      if (error.kind === 'aborted')
        throw new DesignImportError('PARSE_CANCELLED', '解析已取消，未生成草稿');
      if (error.kind === 'output-limit')
        throw new DesignImportError('OUTPUT_LIMIT', '几何输出过大，未截断读取');
      if (error.kind === 'spawn')
        throw new DesignImportError('PARSER_UNAVAILABLE', `解析器无法启动，请运行 scripts/setup-design-import.sh：${error.sourceError?.message ?? error.message}`);
      throw new DesignImportError('PARSE_FAILED', `解析进程退出${error.result.exitCode}：${error.result.stderr.toString('utf8').slice(0, 2000)}`);
    }

    let result: { ok: boolean; draft?: unknown; error?: { code?: string; message?: string } };
    try { result = JSON.parse(text) as typeof result; }
    catch { throw new DesignImportError('PARSER_PROTOCOL', '解析器未返回有效JSON'); }
    if (!result.ok)
      throw new DesignImportError(result.error?.code ?? 'PARSE_FAILED', result.error?.message ?? '解析失败');

    // The parser receives only a generated safe filename; preserve the supplied display name and source bytes hash.
    const raw = result.draft as { source?: { name: string } };
    if (raw?.source) raw.source.name = name;
    return buildDesignReview(raw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
