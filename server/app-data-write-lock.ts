import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const LockRecordSchema = z.object({
  format: z.literal('dsh-app-write-lock'),
  version: z.literal(1),
  pid: z.number().int().positive(),
  token: z.string().uuid(),
  createdAt: z.string().datetime(),
}).strict();

export class AppDataWriteLockError extends Error {
  constructor(message: string) { super(message); this.name = 'AppDataWriteLockError'; }
}

/** Prevents two cooperating DSH services from writing one appData catalog at once. */
export class AppDataWriteLock {
  private readonly lockPath: string;
  private token: string | null = null;

  constructor(appDataDir: string) {
    this.lockPath = join(appDataDir, 'runtime', 'write.lock.json');
  }

  acquire(): () => void {
    if (this.token !== null) throw new AppDataWriteLockError('当前服务已经持有写锁');
    mkdirSync(dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = randomUUID();
      const record = { format: 'dsh-app-write-lock', version: 1, pid: process.pid, token, createdAt: new Date().toISOString() };
      try {
        this.publishRecord(this.lockPath, record);
        this.token = token;
        process.once('exit', this.releaseOnExit);
        return () => this.release();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      const existing = this.readOwner();
      if (existing && this.isAlive(existing.pid)) {
        throw new AppDataWriteLockError(`另一个DSH拆单服务正在写入同一应用数据目录（PID ${existing.pid}），请切回已打开的工作台`);
      }
      if (!existing) {
        throw new AppDataWriteLockError('应用数据目录写锁无法确认持有者，已保留原文件；请关闭旧服务后检查 runtime/write.lock.json');
      }

      // Immutable, token-specific claims serialize stale-owner reclamation.
      // Never remove a claim: deleting/recreating a gate permits an ABA race in
      // which a delayed starter removes a newly acquired live writer's lock.
      this.claimReclamation(existing.token);
      const current = this.readOwner();
      if (!current || current.token !== existing.token || current.pid !== existing.pid) continue;
      if (this.isAlive(current.pid)) throw new AppDataWriteLockError('原写锁持有进程仍在运行，未回收写锁');
      rmSync(this.lockPath, { force: true });
    }
    throw new AppDataWriteLockError('无法取得应用数据目录写锁；没有启动第二个写服务');
  }

  private readonly releaseOnExit = (): void => { this.release(); };

  private release(): void {
    const token = this.token;
    if (token === null) return;
    this.token = null;
    process.removeListener('exit', this.releaseOnExit);
    try {
      const record = LockRecordSchema.parse(JSON.parse(readFileSync(this.lockPath, 'utf8')));
      if (record.pid === process.pid && record.token === token) rmSync(this.lockPath, { force: true });
    } catch { /* Never remove a lock whose ownership cannot be proven. */ }
  }

  private readOwner(): z.infer<typeof LockRecordSchema> | null {
    try { return LockRecordSchema.parse(JSON.parse(readFileSync(this.lockPath, 'utf8'))); }
    catch { return null; }
  }

  private isAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code !== 'ESRCH'; // EPERM/unknown is treated as alive: fail closed.
    }
  }

  private publishRecord(path: string, record: unknown): void {
    const staging = path + '.owner-' + randomUUID();
    let fd: number | undefined;
    try {
      fd = openSync(staging, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd);
      closeSync(fd); fd = undefined;
      // Hard linking publishes a complete immutable record and fails if another
      // owner already claimed this name. No reader can observe a partial record.
      linkSync(staging, path);
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(staging, { force: true });
    }
  }

  private claimReclamation(previousToken: string): void {
    const claimsDir = join(dirname(this.lockPath), 'reclaims');
    mkdirSync(claimsDir, { recursive: true });
    let token = previousToken;
    for (let depth = 0; depth < 64; depth++) {
      const claimPath = join(claimsDir, token + '.json');
      try {
        this.publishRecord(claimPath, { format: 'dsh-app-write-lock', version: 1,
          pid: process.pid, token: randomUUID(), createdAt: new Date().toISOString() });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      let claim: z.infer<typeof LockRecordSchema>;
      try { claim = LockRecordSchema.parse(JSON.parse(readFileSync(claimPath, 'utf8'))); }
      catch { throw new AppDataWriteLockError('写锁恢复记录损坏，已保留记录并停止启动'); }
      if (this.isAlive(claim.pid)) throw new AppDataWriteLockError('另一个启动进程正在恢复写锁，请稍后重试');
      token = claim.token; // A crashed reclaimer has its own immutable successor gate.
    }
    throw new AppDataWriteLockError('写锁恢复链过长，已停止启动并保留现场');
  }
}
