import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { createDesignImportHandler, type DesignInspector } from './design-import-handler';
import { resolveAppPaths } from './app-paths';

const json = (res: http.ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};

export function createDesignImportServer(staticRoot: string, inspect?: DesignInspector): http.Server {
  const root = resolve(staticRoot);
  const designRoute = createDesignImportHandler(resolveAppPaths(), inspect);
  return http.createServer((req, res) => {
    void (async () => {
      const host = req.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host))
        return json(res, 403, { ok: false, error: { code: 'HOST', message: '只允许本机访问' } });
      if (req.headers.origin !== undefined) {
        let allowed = false;
        try { allowed = new URL(req.headers.origin).host === host; } catch { /* malformed origin */ }
        if (!allowed) return json(res, 403, { ok: false, error: { code: 'ORIGIN', message: '拒绝跨来源请求' } });
      }

      if (await designRoute(req, res)) return;
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname.startsWith('/api/'))
        return json(res, 404, { ok: false, error: { code: 'NO_ROUTE', message: '导入工作台没有这个API' } });
      if (req.method !== 'GET')
        return json(res, 405, { ok: false, error: { code: 'METHOD', message: '不支持该操作' } });

      let decoded: string;
      try { decoded = decodeURIComponent(pathname); }
      catch { return json(res, 400, { ok: false, error: { code: 'BAD_PATH', message: '路径编码无效' } }); }
      const file = resolve(root, `.${decoded === '/' ? '/import.html' : decoded}`);
      if (!file.startsWith(root + sep))
        return json(res, 403, { ok: false, error: { code: 'PATH', message: '拒绝访问该路径' } });
      try {
        const content = await readFile(file);
        const mime: Record<string, string> = {
          '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
        };
        res.writeHead(200, {
          'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
      } catch {
        json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '文件不存在' } });
      }
    })().catch(error => {
      if (!res.headersSent)
        json(res, 500, { ok: false, error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) } });
      else res.end();
    });
  });
}
