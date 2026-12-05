import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

export type ChildTaskFailureKind = 'spawn' | 'timeout' | 'aborted' | 'output-limit' | 'exit';

export interface ChildTaskResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface ChildTaskOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  allowNonZeroExit?: boolean;
}

export class ChildTaskError extends Error {
  constructor(
    readonly kind: ChildTaskFailureKind,
    message: string,
    readonly result: ChildTaskResult,
    readonly sourceError?: Error & { code?: string },
  ) {
    super(message);
    this.name = 'ChildTaskError';
  }
}

/** Runs only the child started here; no shell or global process-name termination. */
export function runChildTask(options: ChildTaskOptions): Promise<ChildTaskResult> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    return Promise.reject(new RangeError('timeoutMs必须是正的有限数'));
  if (options.signal?.aborted)
    return Promise.reject(new ChildTaskError('aborted', '任务已取消', emptyResult()));

  const maxStdoutBytes = options.maxStdoutBytes ?? 1024 * 1024;
  const maxStderrBytes = options.maxStderrBytes ?? 64 * 1024;
  const spawnOptions: SpawnOptions = {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  };

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(options.command, options.args, spawnOptions);
    } catch (error) {
      reject(new ChildTaskError('spawn', `无法启动子进程：${errorMessage(error)}`, emptyResult(), asError(error)));
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let pendingFailure: { kind: ChildTaskFailureKind; message: string; sourceError?: Error & { code?: string } } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const result = (exitCode: number | null = null, signal: NodeJS.Signals | null = null): ChildTaskResult => ({
      stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode, signal,
    });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abortListener);
    };
    const settleFailure = (failure: NonNullable<typeof pendingFailure>, exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ChildTaskError(failure.kind, failure.message, result(exitCode, signal), failure.sourceError));
    };
    const requestStop = (kind: 'timeout' | 'aborted' | 'output-limit', message: string) => {
      if (settled || pendingFailure) return;
      pendingFailure = { kind, message };
      try { child.kill('SIGKILL'); } catch { /* The child may have exited between the event and kill. */ }
    };
    const abortListener = () => requestStop('aborted', '任务已取消');

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += data.length;
      if (stdoutBytes > maxStdoutBytes) {
        requestStop('output-limit', `子进程输出超过上限${maxStdoutBytes}字节`);
        return;
      }
      stdout.push(data);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxStderrBytes - stderrBytes;
      if (remaining <= 0) return;
      const kept = data.subarray(0, remaining);
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    child.once('error', (error) => {
      settleFailure({ kind: 'spawn', message: `无法启动子进程：${error.message}`, sourceError: error }, null, null);
    });
    child.once('close', (exitCode, signal) => {
      if (pendingFailure) {
        settleFailure(pendingFailure, exitCode, signal);
        return;
      }
      const completed = result(exitCode, signal);
      if (exitCode !== 0 && !options.allowNonZeroExit) {
        settled = true;
        cleanup();
        reject(new ChildTaskError('exit', `子进程退出码为${String(exitCode)}${signal ? `（${signal}）` : ''}`, completed));
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(completed);
    });

    options.signal?.addEventListener('abort', abortListener, { once: true });
    if (options.signal?.aborted) abortListener();
    timer = setTimeout(() => requestStop('timeout', `子进程运行超过${options.timeoutMs}ms`), options.timeoutMs);
  });
}

function emptyResult(): ChildTaskResult {
  return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: null, signal: null };
}

function asError(error: unknown): (Error & { code?: string }) | undefined {
  return error instanceof Error ? error as Error & { code?: string } : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
