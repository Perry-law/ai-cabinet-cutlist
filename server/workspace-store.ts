import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { canonicalWorkspaceJson } from '../core/workspace';

const NAME_RE = /^[A-Za-z0-9_一-鿿-]+$/;
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const CatalogEntrySchema = z.object({
  id: z.string().uuid(),
  displayName: z.string().min(1),
  savedBasename: z.string().min(6).refine(name => basename(name) === name && !/[\\/]/.test(name) && name.endsWith('.json')),
  updatedAt: z.string().datetime(),
  fileHash: Hash,
  projectHash: Hash,
  cabinetCount: z.number().int().nonnegative(),
}).strict();
const CatalogSchema = z.object({
  format: z.literal('dsh-project-catalog'),
  version: z.literal(1),
  projects: z.array(CatalogEntrySchema),
}).strict();
const TransactionSchema = z.object({
  format: z.literal('dsh-project-save-transaction'),
  version: z.literal(1),
  newEntry: CatalogEntrySchema,
  previousFileHash: Hash.nullable(),
  stagingBasename: z.string().min(1).refine(name => basename(name) === name && !/[\\/]/.test(name)),
}).strict().refine(transaction => {
  const prefix = '.' + transaction.newEntry.savedBasename + '.staging-';
  return transaction.stagingBasename.startsWith(prefix) &&
    z.string().uuid().safeParse(transaction.stagingBasename.slice(prefix.length)).success;
}, '事务暂存名必须属于当前项目及本次UUID，禁止清理其他项目文件');

export type ProjectCatalogEntry = z.infer<typeof CatalogEntrySchema>;
export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  fileAvailable: boolean;
  cabinetCount: number;
}
export interface StoredProject { entry: ProjectCatalogEntry; json: string }
export interface SaveProjectInput {
  projectId: string | null;
  displayName: string;
  expectedFileHash: string | null;
  projectJson: string;
  saveAs?: boolean;
}
export interface SaveProjectResult { entry: ProjectCatalogEntry; catalogPending: boolean }

export class WorkspaceStoreError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'WorkspaceStoreError'; }
}

const rawHash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const projectHash = (value: string): string => {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new WorkspaceStoreError('BAD_PROJECT_JSON', '拆单项目不是合法 JSON'); }
  return createHash('sha256').update(canonicalWorkspaceJson(parsed)).digest('hex');
};
const nameKey = (value: string): string => value.normalize('NFC').toLocaleLowerCase('zh-CN');
// Legacy project names were not always constrained by the current Save dialog.
// Rebuild indexes for safe ordinary filenames without losing spaces/punctuation.
const validBasename = (value: string): boolean => basename(value) === value && value.endsWith('.json') &&
  !/[\\/]/.test(value) && !value.startsWith('.') && !/[\u0000-\u001f\u007f]/.test(value);

function durableNewFile(path: string, content: string | Buffer): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, content, 'utf8'); fsyncSync(fd); }
  catch (error) { closeSync(fd); rmSync(path, { force: true }); throw error; }
  closeSync(fd);
}

function atomicJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    durableNewFile(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Local project index and save transaction boundary; metadata stays out of projectsDir. */
export class WorkspaceStore {
  private readonly catalogPath: string;
  private readonly transactionsDir: string;
  private readonly backupsDir: string;

  constructor(readonly appDataDir: string, readonly projectsDir: string) {
    this.catalogPath = join(appDataDir, 'catalog', 'projects.json');
    this.transactionsDir = join(appDataDir, 'transactions');
    this.backupsDir = join(appDataDir, 'backups');
  }

  listProjects(limit = 100): ProjectSummary[] {
    return this.catalog().projects
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.displayName.localeCompare(b.displayName, 'zh-CN'))
      .slice(0, Math.max(0, Math.min(100, limit)))
      .map(entry => ({ id: entry.id, name: entry.displayName, updatedAt: entry.updatedAt,
        fileAvailable: existsSync(join(this.projectsDir, entry.savedBasename)), cabinetCount: entry.cabinetCount }));
  }

  listProjectNames(): string[] {
    return this.catalog().projects.map(entry => entry.savedBasename.slice(0, -5)).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  readById(id: string): StoredProject {
    const entry = this.catalog().projects.find(project => project.id === id);
    if (!entry) throw new WorkspaceStoreError('NO_PROJECT', `项目不存在或已从索引移除：${id}`);
    return this.readEntry(entry);
  }

  readByName(name: string): StoredProject {
    const wanted = `${name}.json`;
    const entry = this.catalog().projects.find(project => nameKey(project.savedBasename) === nameKey(wanted));
    if (!entry) throw new WorkspaceStoreError('NO_PROJECT', `项目 ${name} 不存在`);
    return this.readEntry(entry);
  }

  saveProject(input: SaveProjectInput): SaveProjectResult {
    let parsed: unknown;
    try { parsed = JSON.parse(input.projectJson); }
    catch { throw new WorkspaceStoreError('BAD_PROJECT_JSON', '无法保存：项目序列化结果不是合法 JSON'); }
    if (parsed === null || typeof parsed !== 'object' ||
      (parsed as { format?: unknown }).format !== 'dsh-modeler-project')
      throw new WorkspaceStoreError('BAD_PROJECT_JSON', '无法保存：内容不是 DSH 拆单项目');
    const catalog = this.catalog();
    const previousEntry = input.projectId && !input.saveAs
      ? catalog.projects.find(project => project.id === input.projectId) ?? null : null;
    if (input.projectId && !input.saveAs && !previousEntry)
      throw new WorkspaceStoreError('PROJECT_INDEX_MISSING', '当前拆单项目不在本机索引中，请使用“另存为”生成新副本');
    if (!previousEntry && (!NAME_RE.test(input.displayName) || input.displayName.includes('..')))
      throw new WorkspaceStoreError('BAD_NAME', '项目名不合法：只允许字母/数字/下划线/中文/连字符，且不含 ..');
    if (previousEntry && nameKey(previousEntry.savedBasename) !== nameKey(`${input.displayName}.json`))
      throw new WorkspaceStoreError('SAVE_AS_REQUIRED', '保存时不能更改当前项目名，请使用“另存为”');
    const targetBasename = previousEntry?.savedBasename ?? `${input.displayName}.json`;
    const targetPath = join(this.projectsDir, targetBasename);

    const targetEntry = catalog.projects.find(project => nameKey(project.savedBasename) === nameKey(targetBasename));
    const targetExists = existsSync(targetPath);
    if (targetEntry && targetEntry.id !== previousEntry?.id)
      throw new WorkspaceStoreError('PROJECT_NAME_CONFLICT', `项目名已被另一个拆单占用：${input.displayName}`);
    if (targetExists && (!previousEntry || targetEntry?.id !== previousEntry.id))
      throw new WorkspaceStoreError('PROJECT_NAME_CONFLICT', `同名拆单文件已存在，为保护旧项目没有覆盖：${input.displayName}`);
    if (previousEntry && !targetExists)
      throw new WorkspaceStoreError('PROJECT_FILE_MISSING', '原拆单文件已不在原位置；请使用“另存为”生成副本');

    const previousBytes = targetExists ? readFileSync(targetPath) : null;
    const previousHash = previousBytes === null ? null : rawHash(previousBytes);
    if (previousEntry && previousHash !== input.expectedFileHash)
      throw new WorkspaceStoreError('PROJECT_EXTERNALLY_CHANGED', '磁盘上的拆单文件已被其他程序修改；为保护两份内容，本次没有覆盖');

    const now = new Date().toISOString();
    const entry = CatalogEntrySchema.parse({
      id: previousEntry?.id ?? randomUUID(), displayName: previousEntry?.displayName ?? input.displayName, savedBasename: targetBasename,
      updatedAt: now, fileHash: rawHash(input.projectJson), projectHash: projectHash(input.projectJson),
      cabinetCount: Array.isArray((parsed as { cabinets?: unknown }).cabinets)
        ? (parsed as { cabinets: unknown[] }).cabinets.length : 0,
    });
    if (previousBytes !== null) {
      const backupDir = join(this.backupsDir, entry.id, `${Date.now()}-${randomUUID()}`);
      mkdirSync(backupDir, { recursive: true });
      const backupPath = join(backupDir, 'project.json');
      durableNewFile(backupPath, previousBytes);
    }

    mkdirSync(this.projectsDir, { recursive: true });
    mkdirSync(this.transactionsDir, { recursive: true });
    const stagingBasename = `.${targetBasename}.staging-${randomUUID()}`;
    const stagingPath = join(this.projectsDir, stagingBasename);
    durableNewFile(stagingPath, input.projectJson);
    const transactionPath = join(this.transactionsDir, `${randomUUID()}.json`);
    try {
      atomicJson(transactionPath, TransactionSchema.parse({
        format: 'dsh-project-save-transaction', version: 1, newEntry: entry,
        previousFileHash: previousHash, stagingBasename,
      }));
    } catch (error) {
      rmSync(stagingPath, { force: true });
      throw error;
    }

    const immediateHash = existsSync(targetPath) ? rawHash(readFileSync(targetPath)) : null;
    if (immediateHash !== previousHash) {
      rmSync(stagingPath, { force: true }); rmSync(transactionPath, { force: true });
      throw new WorkspaceStoreError('PROJECT_EXTERNALLY_CHANGED', '保存期间磁盘文件再次变化；原文件保持不动');
    }
    renameSync(stagingPath, targetPath);

    let catalogPending = false;
    try {
      const next = catalog.projects.filter(project => project.id !== entry.id &&
        nameKey(project.savedBasename) !== nameKey(entry.savedBasename));
      next.push(entry);
      this.writeCatalog(next);
      rmSync(transactionPath, { force: true });
    } catch {
      // Keep the journal; a later startup can replay only after verifying fileHash.
      catalogPending = true;
    }
    return { entry, catalogPending };
  }

  private readEntry(entry: ProjectCatalogEntry): StoredProject {
    const path = join(this.projectsDir, entry.savedBasename);
    let json: string;
    try { json = readFileSync(path, 'utf8'); }
    catch { throw new WorkspaceStoreError('PROJECT_FILE_MISSING', `项目文件不在原位置：${entry.displayName}`); }
    if (rawHash(json) !== entry.fileHash)
      throw new WorkspaceStoreError('PROJECT_EXTERNALLY_CHANGED', `项目文件与索引记录不一致：${entry.displayName}`);
    return { entry, json };
  }

  private catalog(): z.infer<typeof CatalogSchema> {
    this.replayTransactions();
    try {
      const parsed = CatalogSchema.safeParse(JSON.parse(readFileSync(this.catalogPath, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch { /* Missing/corrupt index: rebuild from valid project files. */ }
    const rebuilt = this.rebuildCatalog();
    this.writeCatalog(rebuilt.projects);
    return rebuilt;
  }

  private rebuildCatalog(): z.infer<typeof CatalogSchema> {
    const projects: ProjectCatalogEntry[] = [];
    let files: string[] = [];
    try { files = readdirSync(this.projectsDir).filter(file => file.endsWith('.json') && validBasename(file)).sort(); }
    catch { /* A missing project directory is empty. */ }
    for (const savedBasename of files) {
      try {
        const path = join(this.projectsDir, savedBasename);
        const json = readFileSync(path, 'utf8');
        const parsed: unknown = JSON.parse(json);
        if (parsed === null || typeof parsed !== 'object') continue;
        const record = parsed as { format?: unknown; version?: unknown; cabinets?: unknown };
        if (record.format !== 'dsh-modeler-project' || !Number.isInteger(record.version) ||
          Number(record.version) < 2 || Number(record.version) > 6) continue;
        projects.push(CatalogEntrySchema.parse({
          id: randomUUID(), displayName: savedBasename.slice(0, -5), savedBasename,
          updatedAt: statSync(path).mtime.toISOString(), fileHash: rawHash(json), projectHash: projectHash(json),
          cabinetCount: Array.isArray(record.cabinets) ? record.cabinets.length : 0,
        }));
      } catch { /* Do not index truncated or unrelated JSON files. */ }
    }
    return CatalogSchema.parse({ format: 'dsh-project-catalog', version: 1, projects });
  }

  private writeCatalog(projects: ProjectCatalogEntry[]): void {
    atomicJson(this.catalogPath, CatalogSchema.parse({ format: 'dsh-project-catalog', version: 1, projects }));
  }

  private replayTransactions(): void {
    let files: string[];
    try { files = readdirSync(this.transactionsDir).filter(file => file.endsWith('.json')).sort(); }
    catch { return; }
    for (const file of files) {
      const transactionPath = join(this.transactionsDir, file);
      let transaction: z.infer<typeof TransactionSchema>;
      try { transaction = TransactionSchema.parse(JSON.parse(readFileSync(transactionPath, 'utf8'))); }
      catch { continue; }
      const projectPath = join(this.projectsDir, transaction.newEntry.savedBasename);
      const actualHash = existsSync(projectPath) ? rawHash(readFileSync(projectPath)) : null;
      if (actualHash === transaction.newEntry.fileHash) {
        try {
          const catalog = this.readCatalogOnly();
          const next = catalog.projects.filter(entry => entry.id !== transaction.newEntry.id &&
            nameKey(entry.savedBasename) !== nameKey(transaction.newEntry.savedBasename));
          next.push(transaction.newEntry);
          this.writeCatalog(next);
          rmSync(transactionPath, { force: true });
          rmSync(join(this.projectsDir, transaction.stagingBasename), { force: true });
        } catch { /* Retain journal and file for another recovery attempt. */ }
      } else if (actualHash === transaction.previousFileHash) {
        rmSync(transactionPath, { force: true });
        rmSync(join(this.projectsDir, transaction.stagingBasename), { force: true });
      }
    }
  }

  private readCatalogOnly(): z.infer<typeof CatalogSchema> {
    try { return CatalogSchema.parse(JSON.parse(readFileSync(this.catalogPath, 'utf8'))); }
    catch { return this.rebuildCatalog(); }
  }
}
