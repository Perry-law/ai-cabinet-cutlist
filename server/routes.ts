import type http from 'node:http';
import { cuttingProjectName } from '../core/project-file-name';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { loadModule, moduleHash, ModuleError } from '../core/module';
import { buildModulePreview } from '../core/module-preview';
import type { NestSettings } from '../core/store';
import { runNest } from './nest';
import type { NestDeps } from './nest';
import type { DesignImportRequestHandler } from './design-import-handler';
import type { Session } from './session';
import type { WorkspaceContext } from '../core/workspace';
import type { WorkspaceController, WorkspaceRequestFailure } from './workspace-controller';
import { inspectWorkspacePreflight } from './workspace-preflight';
import { inspectWorkspaceHoleReview } from './workspace-hole-review';
import { inspectWorkspaceCoverage } from './workspace-coverage';
import { watchRequestAbort } from './request-abort';
import { z } from 'zod';

const LOCAL_HOST = /^(127\.0\.0\.1|localhost):/;

/**
 * Host 白名单（防 DNS rebinding）。
 *
 * 默认只认回环。**内测要让手机扫码时**，`serve.ts` 会按 `--host 0.0.0.0` 显式传入
 * 「本机所有局域网地址 + 端口」的精确集合 —— 只有这些 host 能过，不是放开任意 Host。
 */
export type HostAllowList = (host: string) => boolean;
const defaultIsAllowedHost: HostAllowList = host => LOCAL_HOST.test(host);

const deny = (res: http.ServerResponse): void => {
  res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('forbidden');
};

const json = (res: http.ServerResponse, data: unknown, status = 200): void => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
};

const readBody = (req: http.IncomingMessage, maxBytes = Number.POSITIVE_INFINITY): Promise<string> =>
  new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', c => {
      const chunk = c as Buffer;
      size += chunk.length;
      if (size > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => tooLarge ? reject(new Error('BODY_TOO_LARGE')) : resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

// 实时扫 modules/：坏文件进 {error:{file,field,message}} 项；同 id 重复 → 该 id 报错项
function moduleList(modulesDir: string): unknown[] {
  let files: string[];
  try {
    files = readdirSync(modulesDir).filter(f => f.endsWith('.json') && !f.startsWith('_')).sort();
  } catch (e) {
    return [{ error: { file: modulesDir, field: '', message: (e as Error).message } }];
  }
  const out: unknown[] = [];
  const seen = new Map<string, string>();
  for (const f of files) {
    try {
      const m = loadModule(join(modulesDir, f));
      const first = seen.get(m.id);
      if (first !== undefined) {
        out.push({ error: { file: f, field: 'id', message: `模块 id 重复：${m.id}（首次出现在 ${first}）` } });
        continue;
      }
      seen.set(m.id, f);
      out.push({
        id: m.id, name: m.name, doc: m.doc, version: m.version,
        moduleHash: moduleHash(m), params: m.params, globals: m.globals ?? {},
        preview: buildModulePreview(m),
      });
    } catch (e) {
      const me = e instanceof ModuleError ? e : null;
      out.push({
        error: { file: me?.file ?? f, field: me?.field ?? '', message: (e as Error).message },
      });
    }
  }
  return out;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const WorkspaceSaveBodySchema = z.object({ name: z.string().min(1).refine(name => name.trim().length > 0) }).strict();
const WorkspaceOpenBodySchema = z.object({ projectId: z.string().uuid(), discardPolicy: z.enum(['discard', 'cancel']).optional() }).strict();
const WorkspaceRecoverBodySchema = z.object({ recoveryId: z.string().min(1), discardPolicy: z.enum(['discard', 'cancel']).optional() }).strict();
const WorkspaceRecoveryIdBodySchema = z.object({ recoveryId: z.string().min(1) }).strict();
const WorkspaceNewBodySchema = z.object({ discardPolicy: z.enum(['discard', 'cancel']).optional() }).strict();
const WorkspaceImportBodySchema = z.object({ projectJson: z.string(), discardPolicy: z.enum(['discard', 'cancel']).optional() }).strict();
const WorkspacePreflightBodySchema = z.object({
  target: z.enum(['cutlist', 'nest', 'holes', 'ban', 'nc', 'full']),
}).strict();
const WorkspaceHoleReviewBodySchema = z.object({ cabinetId: z.string().min(1).optional() }).strict();
const WorkspaceCoverageBodySchema = z.object({
  target: z.enum(['nc', 'ban', 'both', 'both_labels']),
}).strict();

// 静态服务：限定 staticRoot 目录内（拒 '..'），目录/根默认 index.html
function serveStatic(res: http.ServerResponse, root: string, pathname: string): void {
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); res.end(); return; }
  const base = resolve(root);
  let file = resolve(base, `.${rel}`);
  if (file !== base && !file.startsWith(base + sep)) { deny(res); return; }
  try {
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
    const data = readFileSync(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      // 缓存：内测阶段每次改完 UI 都要重新打包，手机扫码必须立刻拿到新包，不能被浏览器缓存糊住。
      // vite 产物名自带内容指纹（assets/index-<hash>.js），所以 assets 可以长缓存，index.html 必须每次回源。
      'Cache-Control': file.split(sep).includes('assets')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache, must-revalidate',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

async function handle(
  req: http.IncomingMessage, res: http.ServerResponse, initialSession: Session, staticRoot: string,
  options: HandlerOptions,
): Promise<void> {
  // Design reviews are read-only and do not mutate the active project, but the
  // renderer uses this captured document identity to keep its saved review
  // separate when the user switches to another project mid-parse.
  if (options.workspaceController)
    res.setHeader('X-DSH-Workspace', JSON.stringify(options.workspaceController.captureContext()));
  if (options.designImportHandler && await options.designImportHandler(req, res)) return;
  const session = options.workspaceController?.getSession() ?? initialSession;
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');
  const postBody = async (maxBytes = Number.POSITIVE_INFINITY): Promise<unknown> => JSON.parse(await readBody(req, maxBytes));
  const workspace = options.workspaceController;
  const requestContext = () => {
    if (!workspace) return null;
    const raw = req.headers['x-dsh-workspace'];
    if (typeof raw !== 'string') return {
      ok: false as const, status: 400, code: 'MISSING_WORKSPACE_CONTEXT', message: '缺少 X-DSH-Workspace 请求上下文',
    };
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { return {
      ok: false as const, status: 400, code: 'BAD_WORKSPACE_CONTEXT', message: 'X-DSH-Workspace 必须是合法 JSON',
    }; }
    return workspace.validateRequestContext(parsed, true);
  };
  const sendWorkspaceFailure = (result: WorkspaceRequestFailure) =>
    json(res, { ok: false, error: { code: result.code, message: result.message } }, result.status);
  const workspaceJson = (data: unknown, status = 200) => {
    if (workspace) res.setHeader('X-DSH-Workspace', JSON.stringify(workspace.captureContext()));
    json(res, data, status);
  };

  if (workspace && u.pathname === '/api/workspace' && req.method === 'GET') return void workspaceJson(workspace.getMeta());
  if (workspace && u.pathname === '/api/workspace/preflight' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(1024); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '检查请求不是合法 JSON' } }, 400); }
    const parsed = WorkspacePreflightBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '检查目标无效' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const checkSession = workspace.getSession();
    const result = inspectWorkspacePreflight(checkSession, parsed.data.target);
    if (!workspace.isCurrent(context.value))
      return void json(res, { ok: false, error: { code: 'WORKSPACE_STALE', message: '检查期间项目已变化，请重新检查' } }, 409);
    return void workspaceJson(result);
  }
  if (workspace && u.pathname === '/api/workspace/hole-review' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(1024); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '孔位检查请求不是合法 JSON' } }, 400); }
    const parsed = WorkspaceHoleReviewBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '孔位检查请求无效' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    let result;
    try { result = inspectWorkspaceHoleReview(workspace.getSession(), parsed.data.cabinetId, context.value); }
    catch (error) { return void json(res, { ok: false, error: { code: 'HOLE_REVIEW_FAILED', message: (error as Error).message } }, /未知柜体/.test((error as Error).message) ? 400 : 422); }
    if (!workspace.isCurrent(context.value))
      return void json(res, { ok: false, error: { code: 'WORKSPACE_STALE', message: '检查期间项目已变化，请重新检查' } }, 409);
    return void workspaceJson(result);
  }
  if (workspace && u.pathname === '/api/workspace/coverage' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(1024); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '覆盖请求不是合法 JSON' } }, 400); }
    const parsed = WorkspaceCoverageBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '覆盖目标无效' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = inspectWorkspaceCoverage(workspace.getSession(), parsed.data.target, context.value);
    if (!workspace.isCurrent(context.value))
      return void json(res, { ok: false, error: { code: 'WORKSPACE_STALE', message: '覆盖计算期间项目已变化，请重新检查' } }, 409);
    return void workspaceJson(result);
  }
  if (workspace && u.pathname === '/api/workspace/projects' && req.method === 'GET') return void workspaceJson(workspace.listProjects());
  if (workspace && u.pathname === '/api/workspace/recovery' && req.method === 'GET')
    return void workspaceJson(await workspace.listRecovery());
  if (workspace && u.pathname === '/api/workspace/recovery' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    const parsed = WorkspaceRecoverBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '恢复请求无效' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.recover(context.value, parsed.data.recoveryId, parsed.data.discardPolicy ?? 'cancel');
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (workspace && u.pathname === '/api/workspace/recovery/discard' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    const parsed = WorkspaceRecoveryIdBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '恢复编号无效' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.discardRecovery(context.value, parsed.data.recoveryId);
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (workspace && u.pathname === '/api/workspace/new' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    const parsed = WorkspaceNewBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '请求体只允许 discardPolicy' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.newDocument(context.value, parsed.data.discardPolicy ?? 'cancel');
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (workspace && u.pathname === '/api/workspace/import' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(33 * 1024 * 1024); }
    catch (e) {
      const tooLarge = (e as Error).message === 'BODY_TOO_LARGE';
      return void json(res, { ok: false, error: { code: tooLarge ? 'IMPORT_TOO_LARGE' : 'BAD_JSON',
        message: tooLarge ? '拆单项目文件超过32MiB上限' : '请求体不是合法 JSON' } }, tooLarge ? 413 : 400);
    }
    const parsed = WorkspaceImportBodySchema.safeParse(body);
    if (!parsed.success || Buffer.byteLength(parsed.data?.projectJson ?? '', 'utf8') > 32 * 1024 * 1024)
      return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '请求必须包含不超过32MiB的 projectJson' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.importDocument(context.value, parsed.data.projectJson, parsed.data.discardPolicy ?? 'cancel');
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (u.pathname === '/api/modules' && req.method === 'GET') return void json(res, moduleList(session.modulesDir));
  if (u.pathname === '/api/state' && req.method === 'GET') return void workspaceJson(session.view());
  if (u.pathname === '/api/command' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    if (workspace) {
      const context = requestContext();
      if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
      const result = workspace.dispatch(context.value, body);
      if (!result.ok) return void sendWorkspaceFailure(result);
      return void workspaceJson(result.value);
    }
    return void json(res, session.dispatch(body));
  }
  if (u.pathname === '/api/project/list' && req.method === 'GET')
    return void json(res, workspace ? workspace.listProjectNames() : session.listProjects());
  if (workspace && u.pathname === '/api/workspace/save' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    const parsed = WorkspaceSaveBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '请求必须是 {name:string}' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.save(context.value, parsed.data.name);
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (workspace && u.pathname === '/api/workspace/save-as' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    const parsed = WorkspaceSaveBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '请求必须是 {name:string}' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.saveAs(context.value, parsed.data.name);
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (workspace && u.pathname === '/api/workspace/open' && req.method === 'POST') {
    let body: unknown;
    try { body = await postBody(); }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    const parsed = WorkspaceOpenBodySchema.safeParse(body);
    if (!parsed.success) return void json(res, { ok: false, error: { code: 'BAD_REQUEST', message: '请求必须是 {projectId:UUID}' } }, 400);
    const context = requestContext();
    if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
    const result = workspace.openById(context.value, parsed.data.projectId, parsed.data.discardPolicy ?? 'cancel');
    if (!result.ok) return void sendWorkspaceFailure(result);
    return void workspaceJson(result.value);
  }
  if (u.pathname === '/api/project/save' && req.method === 'POST') {
    let body: { name?: unknown; discardPolicy?: unknown };
    try { body = await postBody() as { name?: unknown }; }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    if (workspace) {
      const context = requestContext();
      if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
      if (typeof body.name !== 'string' || !body.name.trim())
        return void json(res, { ok: false, error: { code: 'SAVE', message: '项目名不能为空' } }, 400);
      const result = workspace.save(context.value, body.name);
      if (!result.ok) return void sendWorkspaceFailure(result);
      return void workspaceJson(result.value);
    }
    try { session.saveProject(cuttingProjectName(body.name)); }
    catch (e) { return void json(res, { ok: false, error: { code: 'SAVE', message: (e as Error).message } }, 400); }
    return void json(res, { ok: true });
  }
  if (u.pathname === '/api/project/open' && req.method === 'POST') {
    let body: { name?: unknown; discardPolicy?: unknown };
    try { body = await postBody() as { name?: unknown; discardPolicy?: unknown }; }
    catch { return void json(res, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, 400); }
    if (workspace) {
      const context = requestContext();
      if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
      const discardPolicy = body.discardPolicy === 'discard' ? 'discard' : 'cancel';
      const result = workspace.open(context.value, body.name as string, discardPolicy);
      if (!result.ok) return void sendWorkspaceFailure(result);
      return void workspaceJson(result.value);
    }
    return void json(res, session.openProject(body.name as string));
  }
  // spec §6.1：排样入口；override 不进状态不推进 revision，结构化错误 NestError 原样回
  if (u.pathname === '/api/nest' && req.method === 'POST') {
    let override: Partial<NestSettings>;
    try {
      const raw = await readBody(req);
      const parsed: unknown = raw.trim() === '' ? {} : JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('bad shape');
      override = parsed as Partial<NestSettings>;
    }
    catch { return void json(res, { error: { code: 'BAD_PARAMS', message: '请求体必须是 {partGap?,cutterDiameter?,stockTrim?,sheetL?,sheetW?,seed?,edgeTrim?} 对象' } }, 400); }
    let taskContext: WorkspaceContext | undefined;
    if (workspace) {
      const context = requestContext();
      if (!context?.ok) return void sendWorkspaceFailure(context as WorkspaceRequestFailure);
      taskContext = context.value;
      workspace.beginTask('nest', taskContext);
    }
    const abortWatch = watchRequestAbort(req, res, options.shutdownSignal, options.nestDeps?.signal);
    try {
      // Body parsing may have yielded while another request replaced the document.
      // Take the Session after validating context, never from request arrival time.
      const taskSession = workspace?.getSession() ?? session;
      const result = await runNest(taskSession, override, { ...options.nestDeps, signal: abortWatch.signal });
      if (workspace && taskContext && !workspace.isCurrent(taskContext))
        return void json(res, { ok: false, error: { code: 'WORKSPACE_STALE', message: '排样期间项目已切换，旧结果未应用到当前项目' } }, 409);
      return void workspaceJson(result);
    } finally {
      abortWatch.dispose();
      if (workspace && taskContext) workspace.endTask('nest', taskContext);
    }
  }
  if (u.pathname.startsWith('/api/'))
    return void json(res, { ok: false, error: { code: 'NO_ROUTE', message: '没有这个API' } }, 404);
  if (req.method === 'GET') return serveStatic(res, staticRoot, u.pathname);
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
}

export interface HandlerOptions {
  nestDeps?: Partial<NestDeps>;
  designImportHandler?: DesignImportRequestHandler;
  workspaceController?: WorkspaceController;
  /** Optional per-run desktop gate; browser/legacy handlers leave it unset. */
  desktopSessionCookie?: { name: string; value: string };
  /** Aborts in-flight Python tasks during desktop worker shutdown. */
  shutdownSignal?: AbortSignal;
}

function hasDesktopSessionCookie(header: string | undefined, expected: { name: string; value: string }): boolean {
  if (!header) return false;
  return header.split(';').some(part => {
    const separator = part.indexOf('=');
    return separator >= 0 && part.slice(0, separator).trim() === expected.name &&
      part.slice(separator + 1).trim() === expected.value;
  });
}

export function createHandler(session: Session, staticRoot: string,
  isAllowedHost: HostAllowList = defaultIsAllowedHost, options: HandlerOptions = {}): http.RequestListener {
  return (req, res) => {
    // 同源：Host 必须在白名单内；带 Origin 时其 host 也必须在白名单内；不写任何 CORS 头
    const host = req.headers.host ?? '';
    if (!isAllowedHost(host)) return deny(res);
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost: string | null = null;
      try { originHost = new URL(origin).host; } catch { originHost = null; }
      if (originHost === null || !isAllowedHost(originHost)) return deny(res);
    }
    if (options.desktopSessionCookie && !hasDesktopSessionCookie(req.headers.cookie, options.desktopSessionCookie))
      return deny(res);
    handle(req, res, session, staticRoot, options).catch(e => {
      if (!res.headersSent) json(res, { ok: false, error: { code: 'INTERNAL', message: (e as Error).message } }, 500);
      else res.end();
    });
  };
}
