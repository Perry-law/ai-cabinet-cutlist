import { createHash, randomUUID } from 'node:crypto';
import { canonicalWorkspaceJson, WorkspaceContextSchema, WorkspaceMetaSchema, type WorkspaceContext, type WorkspaceMeta } from '../core/workspace';
import type { CommandError } from '../core/commands';
import type { ViewResult } from '../core/view';
import type { Session } from './session';
import { cuttingProjectName } from '../core/project-file-name';
import { WorkspaceStore, WorkspaceStoreError, type ProjectSummary } from './workspace-store';
import { WorkspaceRecovery, WorkspaceRecoveryError, type RecoverySessionPaths, type RecoverySummary } from './workspace-recovery';

export type WorkspaceBusyTask = 'parse' | 'nest' | 'export';
export type DiscardPolicy = 'discard' | 'cancel';
export type WorkspaceRequestFailure = { ok: false; status: number; code: string; message: string };
export type WorkspaceRequestResult<T> = { ok: true; value: T } | WorkspaceRequestFailure;

export interface WorkspaceControllerOptions {
  initialSession: Session;
  createSession: () => Session;
  store: WorkspaceStore;
  recovery?: WorkspaceRecovery;
  createRecoverySession?: (paths: RecoverySessionPaths) => Session;
}

const failure = (status: number, code: string, message: string): WorkspaceRequestFailure => ({ ok: false, status, code, message });
const isCommandFailure = (value: unknown): value is { ok: false; error: CommandError } =>
  value !== null && typeof value === 'object' && (value as { ok?: unknown }).ok === false;

/**
 * The unified service owns one replaceable Session. All replacement and mutation
 * operations pass through this object so a request created for an older document
 * cannot accidentally operate on the newly active one.
 */
export class WorkspaceController {
  private activeSession: Session;
  private epoch = 0;
  private projectId: string | null = null;
  private displayName = '未命名拆单项目';
  private savedBasename: string | null = null;
  private savedProjectHash: string | null;
  private savedFileHash: string | null = null;
  private recoveryState: WorkspaceMeta['recoveryState'] = 'idle';
  private recoveryAt: string | null = null;
  private recoveryError: string | null = null;
  private readonly workspaceId = randomUUID();
  private readonly taskCounts = new Map<string, Record<WorkspaceBusyTask, number>>();

  constructor(private readonly options: WorkspaceControllerOptions) {
    this.activeSession = options.initialSession;
    this.savedProjectHash = this.projectHash(this.activeSession).hash;
    options.recovery?.beginRun(this.workspaceId);
  }

  getSession(): Session { return this.activeSession; }

  listProjects(): ProjectSummary[] { return this.options.store.listProjects(); }

  listProjectNames(): string[] { return this.options.store.listProjectNames(); }

  captureContext(): WorkspaceContext {
    return WorkspaceContextSchema.parse({ workspaceId: this.workspaceId, epoch: this.epoch, revision: this.activeSession.revision });
  }

  isCurrent(context: WorkspaceContext, includeRevision = true): boolean {
    const current = this.captureContext();
    return current.workspaceId === context.workspaceId && current.epoch === context.epoch &&
      (!includeRevision || current.revision === context.revision);
  }

  validateRequestContext(raw: unknown, requireRevision = true): WorkspaceRequestResult<WorkspaceContext> {
    const parsed = WorkspaceContextSchema.safeParse(raw);
    if (!parsed.success) return failure(400, 'BAD_WORKSPACE_CONTEXT', `工作区上下文无效：${parsed.error.issues[0]?.path.join('.') || 'shape'}`);
    const supplied = parsed.data;
    const current = this.captureContext();
    if (supplied.workspaceId !== current.workspaceId || supplied.epoch !== current.epoch ||
      (requireRevision && supplied.revision !== current.revision))
      return failure(409, 'WORKSPACE_STALE', '当前拆单项目已变化，请刷新页面后重试');
    return { ok: true, value: supplied };
  }

  beginTask(task: WorkspaceBusyTask, context: WorkspaceContext): void {
    const key = this.key(context);
    const counts = this.taskCounts.get(key) ?? { parse: 0, nest: 0, export: 0 };
    counts[task]++;
    this.taskCounts.set(key, counts);
  }

  endTask(task: WorkspaceBusyTask, context: WorkspaceContext): void {
    const key = this.key(context);
    const counts = this.taskCounts.get(key);
    if (!counts) return;
    counts[task] = Math.max(0, counts[task] - 1);
    if (counts.parse === 0 && counts.nest === 0 && counts.export === 0) this.taskCounts.delete(key);
  }

  getMeta(): WorkspaceMeta {
    const { hash, error } = this.projectHash(this.activeSession);
    const busyCounts = this.taskCounts.get(this.key(this.captureContext())) ?? { parse: 0, nest: 0, export: 0 };
    const meta = {
      format: 'dsh-workspace-meta' as const,
      version: 1 as const,
      context: this.captureContext(),
      projectId: this.projectId,
      displayName: this.displayName,
      savedBasename: this.savedBasename,
      dirty: error !== null || hash !== this.savedProjectHash,
      currentProjectHash: error ? null : hash,
      documentError: error,
      savedProjectHash: this.savedProjectHash,
      recoveryState: this.recoveryState,
      recoveryAt: this.recoveryAt,
      recoveryError: this.recoveryError,
      busy: { parse: busyCounts.parse > 0, nest: busyCounts.nest > 0, export: busyCounts.export > 0 },
    };
    return WorkspaceMetaSchema.parse(meta);
  }

  dispatch(context: WorkspaceContext, raw: unknown): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    const action = (raw as { action?: unknown } | null)?.action;
    if (action === 'new_project') {
      if (this.getMeta().dirty) return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改，请先保存或明确放弃后再新建');
      const candidate = this.options.createSession();
      const result = candidate.dispatch(raw);
      if (isCommandFailure(result)) return { ok: true, value: result };
      const { hash } = this.projectHash(candidate);
      this.replaceDocument(candidate, '未命名拆单项目', null, hash, true, null, null);
      return { ok: true, value: result as ViewResult };
    }
    if (action === 'import_project') {
      if (this.getMeta().dirty) return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改，请先保存或明确放弃后再导入');
      const candidate = this.options.createSession();
      const result = candidate.dispatch(raw);
      if (isCommandFailure(result)) return { ok: true, value: result };
      this.replaceDocument(candidate, '未命名拆单项目', null, null, false, null, null);
      return { ok: true, value: result as ViewResult };
    }
    const previousRevision = this.activeSession.revision;
    const result = this.activeSession.dispatch(raw);
    if (!isCommandFailure(result)) {
      this.refreshSavedState();
      if (this.activeSession.revision !== previousRevision) this.scheduleRecovery();
    }
    return { ok: true, value: result };
  }

  setRecoveryStatus(context: WorkspaceContext, status: WorkspaceMeta['recoveryState'], at: string | null, message: string | null): void {
    const current = this.captureContext();
    if (context.workspaceId !== current.workspaceId || context.epoch !== current.epoch) return;
    this.recoveryState = status;
    this.recoveryAt = at;
    this.recoveryError = message;
  }

  listRecovery(): Promise<RecoverySummary[]> {
    return this.options.recovery?.list() ?? Promise.resolve([]);
  }

  recover(context: WorkspaceContext, recoveryId: string, discardPolicy: DiscardPolicy): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    if (this.getMeta().dirty && discardPolicy !== 'discard')
      return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改，请先保存或明确放弃后再恢复');
    if (!this.options.recovery || !this.options.createRecoverySession)
      return failure(503, 'RECOVERY_UNAVAILABLE', '当前服务没有配置恢复能力');
    try {
      const stored = this.options.recovery.load(recoveryId);
      const candidate = this.options.createRecoverySession(stored.paths);
      const result = candidate.importProject(stored.projectJson);
      if (isCommandFailure(result)) return failure(409, 'RECOVERY_PROJECT_INVALID', result.error.message);
      const { hash, error } = this.projectHash(candidate);
      if (error || !hash) return failure(409, 'RECOVERY_PROJECT_INVALID', error?.message ?? '恢复项目无法校验');
      this.replaceDocument(candidate, stored.manifest.displayName, null, null, false, null, null);
      try { this.options.recovery.resolve(recoveryId); } catch { /* Keep a recoverable copy if index cleanup fails. */ }
      this.scheduleRecovery();
      return { ok: true, value: result as ViewResult };
    } catch (error) {
      if (error instanceof WorkspaceRecoveryError)
        return failure(error.code === 'RECOVERY_NOT_PENDING' ? 409 : 422, error.code, error.message);
      return failure(422, 'RECOVERY_INVALID', error instanceof Error ? error.message : String(error));
    }
  }

  discardRecovery(context: WorkspaceContext, recoveryId: string): WorkspaceRequestResult<{ ok: true }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    if (!this.options.recovery) return failure(503, 'RECOVERY_UNAVAILABLE', '当前服务没有配置恢复能力');
    try {
      this.options.recovery.resolve(recoveryId);
      return { ok: true, value: { ok: true } };
    } catch (error) {
      if (error instanceof WorkspaceRecoveryError) return failure(409, error.code, error.message);
      return failure(500, 'RECOVERY_DISCARD_FAILED', error instanceof Error ? error.message : String(error));
    }
  }

  async close(): Promise<void> { await this.options.recovery?.close(); }

  save(context: WorkspaceContext, name: string): WorkspaceRequestResult<{ ok: true; catalogPending?: boolean }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    try {
      return this.persistProject(context, this.savedBasename === null ? cuttingProjectName(name) : name, false);
    } catch (e) {
      if (e instanceof WorkspaceStoreError) return failure(e.code === 'PROJECT_EXTERNALLY_CHANGED' ? 409 : 400, e.code, e.message);
      return failure(400, 'SAVE', (e as Error).message);
    }
  }

  saveAs(context: WorkspaceContext, name: string): WorkspaceRequestResult<{ ok: true; catalogPending?: boolean }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    try { return this.persistProject(context, cuttingProjectName(name), true); }
    catch (e) {
      if (e instanceof WorkspaceStoreError) return failure(e.code === 'PROJECT_EXTERNALLY_CHANGED' ? 409 : 400, e.code, e.message);
      return failure(400, 'SAVE', (e as Error).message);
    }
  }

  newDocument(context: WorkspaceContext, discardPolicy: DiscardPolicy): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    if (this.getMeta().dirty && discardPolicy !== 'discard')
      return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改');
    const candidate = this.options.createSession();
    const result = candidate.dispatch({ action: 'new_project' });
    if (isCommandFailure(result)) return { ok: true, value: result };
    const { hash } = this.projectHash(candidate);
    this.replaceDocument(candidate, '未命名拆单项目', null, hash, true, null, null);
    return { ok: true, value: result as ViewResult };
  }

  importDocument(context: WorkspaceContext, projectJson: string, discardPolicy: DiscardPolicy): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    if (this.getMeta().dirty && discardPolicy !== 'discard')
      return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改');
    const candidate = this.options.createSession();
    const result = candidate.importProject(projectJson);
    if (isCommandFailure(result)) return { ok: true, value: result };
    this.replaceDocument(candidate, '未命名拆单项目', null, null, false, null, null);
    return { ok: true, value: result as ViewResult };
  }

  open(context: WorkspaceContext, name: string, discardPolicy: DiscardPolicy = 'cancel'): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    if (this.getMeta().dirty && discardPolicy !== 'discard') return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改，请先保存或明确放弃后再打开其他项目');
    try { return this.openStored(this.options.store.readByName(name)); }
    catch (e) {
      if (e instanceof WorkspaceStoreError) return failure(409, e.code, e.message);
      return failure(400, 'OPEN', (e as Error).message);
    }
  }

  openById(context: WorkspaceContext, projectId: string, discardPolicy: DiscardPolicy = 'cancel'): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const checked = this.validateRequestContext(context, true);
    if (!checked.ok) return checked;
    if (this.getMeta().dirty && discardPolicy !== 'discard') return failure(409, 'UNSAVED_CHANGES', '当前拆单有未保存修改，请先保存或明确放弃后再打开其他项目');
    try { return this.openStored(this.options.store.readById(projectId)); }
    catch (e) {
      if (e instanceof WorkspaceStoreError) return failure(409, e.code, e.message);
      return failure(400, 'OPEN', (e as Error).message);
    }
  }

  private openStored(stored: { entry: { id: string; displayName: string; savedBasename: string; fileHash: string }; json: string }): WorkspaceRequestResult<ViewResult | { ok: false; error: CommandError }> {
    const candidate = this.options.createSession();
    const result = candidate.importProject(stored.json);
    if (isCommandFailure(result)) return { ok: true, value: result };
    const { hash, error } = this.projectHash(candidate);
    if (error || !hash) return failure(400, 'OPEN_INVALID', error?.message ?? '无法读取拆单项目');
    this.replaceDocument(candidate, stored.entry.displayName, stored.entry.savedBasename, hash, true,
      stored.entry.id, stored.entry.fileHash);
    return { ok: true, value: result as ViewResult };
  }

  private persistProject(context: WorkspaceContext, name: string, saveAs: boolean): WorkspaceRequestResult<{ ok: true; catalogPending?: boolean }> {
    const projectJson = this.activeSession.serializeProject();
    const result = this.options.store.saveProject({
      projectId: this.projectId,
      displayName: name,
      expectedFileHash: saveAs ? null : this.savedFileHash,
      projectJson,
      saveAs,
    });
    // Saving is synchronous; this guard remains explicit so an eventual async
    // store cannot update the replacement document's identity by mistake.
    if (!this.isCurrent(context)) return failure(409, 'WORKSPACE_STALE', '保存完成时当前拆单已变化；文件已保留，请重新读取项目状态');
    const { hash, error } = this.projectHash(this.activeSession);
    if (error || !hash) return failure(500, 'PROJECT_HASH_FAILED', error?.message ?? '无法计算拆单项目指纹');
    this.projectId = result.entry.id;
    this.savedBasename = result.entry.savedBasename;
    this.displayName = result.entry.displayName;
    this.savedFileHash = result.entry.fileHash;
    this.savedProjectHash = result.entry.projectHash;
    return { ok: true, value: { ok: true, ...(result.catalogPending ? { catalogPending: true } : {}) } };
  }

  private replaceDocument(session: Session, displayName: string, savedBasename: string | null, savedHash: string | null,
    clean: boolean, projectId: string | null, fileHash: string | null): void {
    this.activeSession = session;
    this.epoch++;
    this.projectId = clean ? projectId : null;
    this.displayName = displayName;
    this.savedBasename = savedBasename;
    this.savedProjectHash = clean ? savedHash : null;
    this.savedFileHash = clean ? fileHash : null;
    this.recoveryState = 'idle';
    this.recoveryAt = null;
    this.recoveryError = null;
    const context = this.captureContext();
    this.options.recovery?.updateEpoch(context);
    if (!clean) this.options.recovery?.schedule({ session, context, displayName });
  }

  private scheduleRecovery(): void {
    const context = this.captureContext();
    this.options.recovery?.schedule({ session: this.activeSession, context, displayName: this.displayName });
  }

  private refreshSavedState(): void {
    // Hash is computed lazily by getMeta; here the successful command must not
    // replace the last explicitly saved hash.
  }

  private projectHash(session: Session): { hash: string | null; error: { code: string; message: string } | null } {
    try {
      const parsed: unknown = JSON.parse(session.serializeProject());
      const canonical = canonicalWorkspaceJson(parsed);
      return { hash: createHash('sha256').update(canonical).digest('hex'), error: null };
    } catch (e) {
      return { hash: null, error: { code: 'DOCUMENT_INVALID', message: e instanceof Error ? e.message : String(e) } };
    }
  }

  private key(context: WorkspaceContext): string { return `${context.workspaceId}:${context.epoch}`; }
}
