// 服务端 API 客户端（spec §3 契约）。类型直接引 core/server 的权威定义，零翻译。
import type { CommandError } from '../../core/commands';
import { cuttingProjectName } from '../../core/project-file-name';
import type { NestSettings } from '../../core/store';
import type { ViewResult } from '../../core/view';
export type CabinetView = ViewResult['cabinets'][number];
import type { NestResult } from '../../server/nest';
import type { ModuleMeta } from './form';
import type { WorkspaceContext, WorkspaceMeta } from '../../core/workspace';
import { WorkspaceContextSchema } from '../../core/workspace';
import type { PreflightReport, PreflightTarget } from '../../core/preflight';
import type { CoverageReport, CoverageTarget } from '../../adapter/production-coverage';
import type { HoleReviewReport } from '../../adapter/hole-review';

export type { CommandError, NestSettings, ViewResult, NestResult, ModuleMeta };

// /api/modules 的坏模块占位项（spec §3：不拖垮列表）
export interface ModuleErrorItem { error: { file: string; field: string; message: string } }
export type ModuleListItem = ModuleMeta | ModuleErrorItem;

export interface ErrResult { ok: false; error: CommandError }
export interface WorkspaceProjectSummary {
  id: string; name: string; updatedAt: string; fileAvailable: boolean; cabinetCount: number;
}
export interface WorkspaceRecoverySummary {
  id: string; displayName: string | null; createdAt: string | null;
  status: 'ready' | 'unavailable'; reason: string | null;
}
export interface SavedDesignReview {
  reviewId: string; sha256: string; review: import('../../adapter/design-import').DesignReview;
}
export interface WorkspacePreflightResult {
  report: PreflightReport;
  freshness: 'notRequired' | 'missing' | 'current' | 'stale';
  candidateAvailability: { cutlistCsv: boolean; holesCsv: boolean; currentNest: boolean; banBoards: boolean };
}

let cachedWorkspaceContext: WorkspaceContext | null = null;
let workspaceEndpointAvailable: boolean | null = null;

/** UI-only storage keys must follow the active document epoch, never the project JSON. */
export function getWorkspaceContextSnapshot(): WorkspaceContext | null { return cachedWorkspaceContext; }

const sameDocument = (a: WorkspaceContext, b: WorkspaceContext): boolean =>
  a.workspaceId === b.workspaceId && a.epoch === b.epoch;
const staleDocument = () => new Error('当前拆单项目已变化，旧页面或旧回执已过期，请刷新页面后重试');
function responseContext(response: Response): WorkspaceContext | null {
  const raw = response.headers.get('X-DSH-Workspace');
  if (!raw) return null;
  try { return WorkspaceContextSchema.parse(JSON.parse(raw)); }
  catch { throw new Error('服务端工作区上下文无效，请刷新页面后重试'); }
}

async function workspaceHeader(): Promise<Record<string, string>> {
  if (workspaceEndpointAvailable === false) return {};
  if (cachedWorkspaceContext === null) {
    const response = await fetch('/api/workspace');
    if (response.status === 404) {
      workspaceEndpointAvailable = false; // Legacy createServer/CLI service.
      return {};
    }
    if (!response.ok) throw await responseError(response);
    const meta = await response.json() as WorkspaceMeta;
    const supplied = WorkspaceContextSchema.parse(meta.context);
    if (cachedWorkspaceContext && !sameDocument(cachedWorkspaceContext, supplied)) throw staleDocument();
    cachedWorkspaceContext = supplied;
    workspaceEndpointAvailable = true;
  }
  return { 'X-DSH-Workspace': JSON.stringify(cachedWorkspaceContext) };
}

async function responseError(response: Response): Promise<Error> {
  try {
    const body = await response.json() as { error?: { message?: unknown } };
    if (typeof body.error?.message === 'string') return new Error(body.error.message);
  } catch { /* Keep the HTTP status when no structured message is available. */ }
  return new Error(`HTTP ${response.status}`);
}

const json = async <T>(res: Response): Promise<T> => {
  if (!res.ok) throw await responseError(res);
  const body = await res.json() as T;
  const supplied = responseContext(res);
  if (supplied && cachedWorkspaceContext && !sameDocument(supplied, cachedWorkspaceContext)) throw staleDocument();
  return body;
};

const post = async (url: string, body: unknown): Promise<Response> => {
  const contextHeaders = await workspaceHeader();
  const requested = contextHeaders['X-DSH-Workspace']
    ? WorkspaceContextSchema.parse(JSON.parse(contextHeaders['X-DSH-Workspace'])) : null;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...contextHeaders },
    body: JSON.stringify(body),
  });
  // A successful write returns its resulting context. A stale 409 deliberately
  // carries no new context, so an old page cannot silently adopt another project.
  // A response for A must not be rendered after an independent request opened B.
  if (requested && cachedWorkspaceContext && !sameDocument(requested, cachedWorkspaceContext)) throw staleDocument();
  if (response.ok) {
    const next = responseContext(response);
    if (next && requested) {
      const action = (body as { action?: unknown } | null)?.action;
      const replacement = ['/api/project/open', '/api/workspace/open', '/api/workspace/new', '/api/workspace/import', '/api/workspace/recovery'].includes(url) ||
        (url === '/api/command' && (action === 'new_project' || action === 'import_project'));
      if (next.workspaceId !== requested.workspaceId ||
        (next.epoch !== requested.epoch && !(replacement && next.epoch === requested.epoch + 1))) throw staleDocument();
      if (!cachedWorkspaceContext || next.epoch > cachedWorkspaceContext.epoch || next.revision >= cachedWorkspaceContext.revision)
        cachedWorkspaceContext = next;
    }
  }
  return response;
};

export async function getModules(): Promise<ModuleListItem[]> {
  return json<ModuleListItem[]>(await fetch('/api/modules'));
}

export async function getState(): Promise<ViewResult> {
  const response = await fetch('/api/state');
  if (!response.ok) throw await responseError(response);
  const supplied = responseContext(response);
  if (supplied) {
    if (cachedWorkspaceContext && !sameDocument(cachedWorkspaceContext, supplied)) throw staleDocument();
    if (!cachedWorkspaceContext || supplied.revision >= cachedWorkspaceContext.revision) cachedWorkspaceContext = supplied;
    workspaceEndpointAvailable = true;
  }
  return json<ViewResult>(response);
}

export async function getWorkspaceMeta(): Promise<WorkspaceMeta | null> {
  const response = await fetch('/api/workspace');
  if (response.status === 404) return null;
  return json<WorkspaceMeta>(response);
}

export async function listWorkspaceProjects(): Promise<WorkspaceProjectSummary[]> {
  return json<WorkspaceProjectSummary[]>(await fetch('/api/workspace/projects'));
}

export async function listWorkspaceRecoveries(): Promise<WorkspaceRecoverySummary[]> {
  return json<WorkspaceRecoverySummary[]>(await fetch('/api/workspace/recovery'));
}

export async function saveDesignReview(reviewId: string): Promise<{ ok: true; reviewId: string; sha256: string }> {
  return json(await post('/api/design/reviews', { reviewId }));
}

export async function getDesignReview(reviewId: string): Promise<SavedDesignReview> {
  return json<SavedDesignReview>(await fetch('/api/design/reviews/' + encodeURIComponent(reviewId)));
}

export async function createWorkspaceProject(discardPolicy: 'discard' | 'cancel'): Promise<ViewResult | ErrResult> {
  return json<ViewResult | ErrResult>(await post('/api/workspace/new', { discardPolicy }));
}

export async function openWorkspaceProject(projectId: string, discardPolicy: 'discard' | 'cancel'): Promise<ViewResult | ErrResult> {
  return json<ViewResult | ErrResult>(await post('/api/workspace/open', { projectId, discardPolicy }));
}

export async function recoverWorkspaceProject(recoveryId: string, discardPolicy: 'discard' | 'cancel'): Promise<ViewResult | ErrResult> {
  return json<ViewResult | ErrResult>(await post('/api/workspace/recovery', { recoveryId, discardPolicy }));
}

export async function discardWorkspaceRecovery(recoveryId: string): Promise<void> {
  const response = await post('/api/workspace/recovery/discard', { recoveryId });
  const result = await json<{ ok: boolean; error?: { message?: string } }>(response);
  if (result.ok !== true) throw new Error(result.error?.message ?? '放弃恢复副本失败');
}

export async function checkWorkspacePreflight(target: PreflightTarget): Promise<WorkspacePreflightResult> {
  return json<WorkspacePreflightResult>(await post('/api/workspace/preflight', { target }));
}

export async function checkWorkspaceHoleReview(cabinetId?: string): Promise<HoleReviewReport> {
  return json<HoleReviewReport>(await post('/api/workspace/hole-review', cabinetId ? { cabinetId } : {}));
}

export async function getWorkspaceCoverage(target: CoverageTarget): Promise<CoverageReport> {
  return json<CoverageReport>(await post('/api/workspace/coverage', { target }));
}

export async function send(cmd: unknown): Promise<ViewResult | ErrResult> {
  return json<ViewResult | ErrResult>(await post('/api/command', cmd));
}

// spec §6.1：一次性覆盖参数不进状态；响应回显实际生效值（路由 T8 接入服务）
export async function nest(override: Partial<NestSettings>): Promise<NestResult | { error: CommandError }> {
  return json<NestResult | { error: CommandError }>(await post('/api/nest', override));
}

export async function listProjects(): Promise<string[]> {
  return json<string[]>(await fetch('/api/project/list'));
}

export async function saveProject(name: string): Promise<{ catalogPending: boolean }> {
  const r = await post('/api/project/save', { name });
  const body = await json<{ ok?: boolean; catalogPending?: boolean; error?: { message: string } }>(r);
  if (body.ok !== true) throw new Error(body.error?.message ?? '保存失败');
  return { catalogPending: body.catalogPending === true };
}

export async function saveProjectAs(name: string): Promise<{ catalogPending: boolean }> {
  await workspaceHeader();
  if (workspaceEndpointAvailable === false) return saveProject(name);
  const r = await post('/api/workspace/save-as', { name: cuttingProjectName(name) });
  const body = await json<{ ok?: boolean; catalogPending?: boolean; error?: { message: string } }>(r);
  if (body.ok !== true) throw new Error(body.error?.message ?? '另存为失败');
  return { catalogPending: body.catalogPending === true };
}

export async function openProject(name: string): Promise<ViewResult | ErrResult> {
  return json<ViewResult | ErrResult>(await post('/api/project/open', { name }));
}

export async function openProjectWithPolicy(name: string, discardPolicy: 'discard' | 'cancel'): Promise<ViewResult | ErrResult> {
  return json<ViewResult | ErrResult>(await post('/api/project/open', { name, discardPolicy }));
}

export async function importProjectJson(projectJson: string, discardPolicy: 'discard' | 'cancel'): Promise<ViewResult | ErrResult> {
  await workspaceHeader();
  if (workspaceEndpointAvailable === false) return send({ action: 'import_project', json: projectJson });
  return json<ViewResult | ErrResult>(await post('/api/workspace/import', { projectJson, discardPolicy }));
}
