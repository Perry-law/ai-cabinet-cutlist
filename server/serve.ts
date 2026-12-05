import http from 'node:http';
import { networkInterfaces as ipv4 } from 'node:os';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Session } from './session';
import { createHandler, type HandlerOptions, type HostAllowList } from './routes';
import { resolveAppPaths } from './app-paths';
import { createWorkspaceService } from './workspace-service';
import { AppDataWriteLockError } from './app-data-write-lock';

export { Session } from './session';
export { createHandler } from './routes';

export function createServer(session: Session, staticRoot: string,
  isAllowedHost?: HostAllowList, options: HandlerOptions = {}): http.Server {
  return http.createServer(createHandler(session, staticRoot, isAllowedHost, options));
}

const isOurs = async (port: number): Promise<boolean> => {
  try { return (await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(1500) })).ok; }
  catch { return false; }
};

const listen = (srv: http.Server, port: number, host: string): Promise<void> =>
  new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, host, () => resolve());
  });

/** 本机所有非回环 IPv4，用来告诉手机该连哪个地址（内测：手机同 WiFi 扫码看 3D）。 */
const lanAddresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(ipv4())) {
    for (const ni of list as { address: string; internal: boolean; family: string }[]) {
      if (ni.internal || ni.family !== 'IPv4') continue;
      // 跳过代理/虚拟网卡：198.18.0.0/15 是常见代理 TUN 段，169.254 是链路本地，手机连不上
      if (ni.address.startsWith('198.18.') || ni.address.startsWith('198.19.') ||
        ni.address.startsWith('169.254.')) continue;
      out.push(ni.address);
    }
  }
  return out;
};

async function main(): Promise<void> {
  const arg = (name: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    if (i < 0) return undefined;
    const value = process.argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`--${name}缺少参数`);
    return value;
  };
  const pathOverrides: Record<string, string> = {};
  const addPathArg = (cliName: string, pathName: string) => {
    const value = arg(cliName);
    if (value !== undefined) pathOverrides[pathName] = value;
  };
  addPathArg('modules', 'bundledModulesDir');
  addPathArg('hardware', 'bundledHardwareDir');
  addPathArg('rules', 'bundledRulesDir');
  addPathArg('projects', 'projectsDir');
  addPathArg('static', 'uiRoot');
  addPathArg('nest-tools', 'nestToolsDir');
  addPathArg('python', 'pythonExe');
  const paths = resolveAppPaths(pathOverrides, process.cwd());
  // 默认只听回环（安全）。内测要让手机扫码访问时用 `--host 0.0.0.0`。
  const host = arg('host') ?? process.env.DSH_MODELER_HOST ?? '127.0.0.1';
  const start = Number.parseInt(arg('port') ?? '7391', 10);
  // 内测：只有 `--host 0.0.0.0` 时，才把本机局域网地址按**端口精确**加进 Host 白名单。
  // 默认仍是「只听回环 + 只认回环 Host」，不因为加了局域网模式而放宽。
  const lanHosts = new Set<string>(['127.0.0.1', 'localhost', '[::1]']);
  if (host === '0.0.0.0') for (const a of lanAddresses()) lanHosts.add(a);
  const allowedHosts = (h: string): boolean => {
    const m = /^(.+):(\d+)$/.exec(h);
    if (!m) return false;
    return lanHosts.has(m[1]!) && Number(m[2]) >= start && Number(m[2]) <= 7399;
  };
  let service: ReturnType<typeof createWorkspaceService>;
  try { service = createWorkspaceService(paths, { isAllowedHost: allowedHosts }); }
  catch (error) {
    // The running instance holds this lock, so the old port-conflict branch
    // cannot discover it after constructing a second service.
    if (error instanceof AppDataWriteLockError) {
      for (let port = start; port <= 7399; port++) {
        if (!await isOurs(port)) continue;
        console.log(`端口 ${port} 已有 dsh-modeler 会话在运行（已在运行）`);
        return;
      }
    }
    throw error;
  }
  for (let port = start; port <= 7399; port++) {
    const srv = service.createServer();
    try { await listen(srv, port, host); }
    catch (e) {
      srv.close();
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      // 占用者是本会话 → 「已在运行」退出码 0（启动脚本据此直接开浏览器）；否则换端口
      if (await isOurs(port)) {
        console.log(`端口 ${port} 已有 dsh-modeler 会话在运行（已在运行）`);
        process.exit(0);
      }
      continue;
    }
    srv.once('close', () => { void service.close().catch(() => undefined); });
    console.log(`dsh-modeler 服务：http://127.0.0.1:${port}`);
    if (host === '0.0.0.0') {
      const lan = lanAddresses();
      if (lan.length) {
        console.log('局域网可达（手机同 WiFi 用这些地址）：');
        for (const a of lan) console.log(`  http://${a}:${port}`);
        console.log(`扫码直达某个柜：http://${lan[0]}:${port}/#/cab/<柜体id>`);
      } else {
        console.log('警告：没有检测到局域网 IPv4，手机可能连不上');
      }
    }
    return;
  }
  await service.close();
  console.error('端口 7391–7399 均被占用且非本会话');
  process.exit(1);
}

const invoked = process.argv[1];
if (invoked) {
  try {
    if (realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url)))
      void main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
  } catch { /* 非主入口（被 import），不启动监听 */ }
}
