import type http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectDesignFile, DesignImportError, MAX_DESIGN_BYTES, type InspectOptions } from '../adapter/design-import-runner';
import type { DesignReview } from '../adapter/design-import';
import { validateAppPaths, type AppPaths } from './app-paths';
import { DesignReviewStore, DesignReviewStoreError } from './design-review-store';
import { watchRequestAbort } from './request-abort';

const MAX_BODY = Math.ceil(MAX_DESIGN_BYTES * 4 / 3) + 8192;
const json = (res: http.ServerResponse, status: number, value: unknown) => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};

export type DesignInspector = (
  data: Uint8Array,
  name: string,
  options?: InspectOptions,
) => Promise<DesignReview>;

export type DesignImportRequestHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => Promise<boolean>;

/** API handler only. The caller owns Host/Origin checks and shares this instance for one parse lock. */
export function createDesignImportHandler(
  pathsIn: AppPaths, inspect: DesignInspector = inspectDesignFile, store?: DesignReviewStore,
  shutdownSignal?: AbortSignal,
): DesignImportRequestHandler {
  const paths = validateAppPaths(pathsIn);
  const reviews = store ?? new DesignReviewStore(paths.appDataDir);
  let parsing = false;

  return async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/design/reviews' && req.method === 'POST') {
      try {
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const chunk of req) { bytes += (chunk as Buffer).length; if (bytes > 2048) throw new Error('BODY_TOO_LARGE'); chunks.push(chunk as Buffer); }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
          || typeof (body as { reviewId?: unknown }).reviewId !== 'string') {
          json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: '请求必须只包含服务端返回的reviewId' } });
          return true;
        }
        const saved = reviews.save((body as { reviewId: string }).reviewId);
        json(res, 200, { ok: true, ...saved });
      } catch (error) {
        const typed = error instanceof DesignReviewStoreError ? error : null;
        const code = typed?.code ?? ((error as Error).message === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'BAD_JSON');
        const status = typed ? (typed.code === 'REVIEW_NOT_FOUND' ? 404 : 422) : code === 'BODY_TOO_LARGE' ? 413 : 400;
        json(res, status, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
      }
      return true;
    }
    const savedReview = /^\/api\/design\/reviews\/([^/]+)$/.exec(pathname);
    if (savedReview && req.method === 'GET') {
      try { json(res, 200, { ok: true, ...reviews.load(decodeURIComponent(savedReview[1]!)) }); }
      catch (error) {
        const typed = error instanceof DesignReviewStoreError ? error : null;
        const code = typed?.code ?? 'BAD_REVIEW_ID';
        json(res, typed?.code === 'REVIEW_NOT_FOUND' ? 404 : 422, {
          ok: false, error: { code, message: error instanceof Error ? error.message : String(error) },
        });
      }
      return true;
    }
    if (pathname === '/api/design/sample' && req.method === 'GET') {
      try {
        const sample = await readFile(join(paths.designSamplesDir, '六板柜_几何样例.skp'));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(sample);
      } catch {
        json(res, 404, { ok: false, error: { code: 'SAMPLE_UNAVAILABLE', message: '内置合成样例不可用' } });
      }
      return true;
    }
    if (pathname !== '/api/design/inspect' || req.method !== 'POST') return false;

    try {
      if (parsing) {
        json(res, 409, { ok: false, error: { code: 'PARSER_BUSY', message: '上一份文件仍在解析，请稍后重试' } });
        return true;
      }
      if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
        json(res, 415, { ok: false, error: { code: 'CONTENT_TYPE', message: '请发送JSON文件请求' } });
        return true;
      }
      if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) {
        json(res, 413, { ok: false, error: { code: 'FILE_LIMIT', message: '上传超过64MiB' } });
        return true;
      }

      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += (chunk as Buffer).length;
        if (bytes > MAX_BODY) throw new DesignImportError('FILE_LIMIT', '上传超过64MiB');
        chunks.push(chunk as Buffer);
      }

      let body: Record<string, unknown>;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body; }
      catch {
        json(res, 400, { ok: false, error: { code: 'BAD_JSON', message: '不是合法JSON' } });
        return true;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !['name', 'base64', 'unit'].includes(key))
        || typeof body.name !== 'string' || typeof body.base64 !== 'string'
        || (body.unit !== undefined && !['mm', 'cm', 'm', 'inch'].includes(body.unit as string))) {
        json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: '需要name/base64，可选unit；不接收本机路径' } });
        return true;
      }
      const data = Buffer.from(body.base64, 'base64');
      if (data.toString('base64') !== body.base64) {
        json(res, 400, { ok: false, error: { code: 'BAD_BASE64', message: '文件编码无效' } });
        return true;
      }
      if (parsing) {
        json(res, 409, { ok: false, error: { code: 'PARSER_BUSY', message: '上一份文件仍在解析，请稍后重试' } });
        return true;
      }

      parsing = true;
      const abortWatch = watchRequestAbort(req, res, shutdownSignal);
      try {
        const options: InspectOptions = {
          python: paths.pythonExe,
          readerPath: paths.designReaderFile,
          pythonSitePackagesDir: paths.pythonSitePackagesDir,
          signal: abortWatch.signal,
          ...(body.unit ? { unit: body.unit as 'mm' | 'cm' | 'm' | 'inch' } : {}),
        };
        const review = await inspect(data, body.name, options);
        const reviewId = reviews.issue(review);
        const saved = reviews.save(reviewId);
        json(res, 200, { ok: true, reviewId, sha256: saved.sha256, review });
      } finally {
        abortWatch.dispose();
        parsing = false;
      }
    } catch (error) {
      const reviewError = error instanceof DesignReviewStoreError ? error : null;
      const code = error instanceof DesignImportError ? error.code : reviewError?.code ?? 'INTERNAL';
      const status = error instanceof DesignImportError ? (error.code === 'FILE_LIMIT' ? 413 : 422)
        : reviewError?.code === 'REVIEW_TOO_LARGE' ? 413 : 500;
      json(res, status, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
    return true;
  };
}
