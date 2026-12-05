import http from 'node:http';
import { resolve } from 'node:path';
import type { DesignInspector } from './design-import-handler';
import { createDesignImportHandler } from './design-import-handler';
import { sessionPathsFromAppPaths, validateAppPaths, type AppPaths } from './app-paths';
import { nestDepsFromAppPaths } from './nest';
import { createHandler, type HostAllowList } from './routes';
import { Session } from './session';
import { WorkspaceController } from './workspace-controller';
import { WorkspaceStore } from './workspace-store';
import { AppDataWriteLock } from './app-data-write-lock';
import { WorkspaceRecovery } from './workspace-recovery';

export interface WorkspaceServiceOptions {
  /** For controlled tests/legacy adapters; normal construction creates exactly one Session here. */
  session?: Session;
  /** Optional factory for atomic candidate-session replacement in the unified service. */
  createSession?: () => Session;
  staticRoot?: string;
  isAllowedHost?: HostAllowList;
  designInspector?: DesignInspector;
  /** Enabled only by trusted desktop main/worker startup. */
  desktopSessionCookie?: { name: string; value: string };
  /** Aborts in-flight Python tasks during desktop worker shutdown. */
  shutdownSignal?: AbortSignal;
}

export interface WorkspaceService {
  readonly paths: AppPaths;
  readonly session: Session;
  readonly controller: WorkspaceController;
  readonly handler: http.RequestListener;
  close(): Promise<void>;
  createServer(): http.Server;
}

/** Composes one Session, one route tree, and one design-parser lock without binding a port. */
export function createWorkspaceService(pathsIn: AppPaths, options: WorkspaceServiceOptions = {}): WorkspaceService {
  const paths = validateAppPaths(pathsIn);
  const close = new AppDataWriteLock(paths.appDataDir).acquire();
  let controllerRef: WorkspaceController | undefined;
  const recovery = new WorkspaceRecovery(paths.appDataDir, {
    statusListener: (context, status, at, message) => controllerRef?.setRecoveryStatus(context, status, at, message),
  });
  try {
    const sessionPaths = sessionPathsFromAppPaths(paths);
    const session = options.session ?? new Session(
      sessionPaths.modulesDir,
      sessionPaths.projectsDir,
      sessionPaths.rulePaths,
    );
    const controller = new WorkspaceController({
      initialSession: session,
      createSession: options.createSession ?? (() => new Session(
        sessionPaths.modulesDir, sessionPaths.projectsDir, sessionPaths.rulePaths,
      )),
      createRecoverySession: recoveryPaths => new Session(
        recoveryPaths.modulesDir, sessionPaths.projectsDir,
        { hardwareDir: recoveryPaths.hardwareDir, rulesDir: recoveryPaths.rulesDir },
      ),
      store: new WorkspaceStore(paths.appDataDir, paths.projectsDir),
      recovery,
    });
    controllerRef = controller;
    const staticRoot = options.staticRoot ? resolve(options.staticRoot) : paths.uiRoot;
    const designImportHandler = createDesignImportHandler(paths, options.designInspector, undefined, options.shutdownSignal);
    let closePromise: Promise<void> | null = null;
    const handler = createHandler(session, staticRoot, options.isAllowedHost, {
      nestDeps: nestDepsFromAppPaths(paths),
      designImportHandler,
      workspaceController: controller,
      ...(options.desktopSessionCookie ? { desktopSessionCookie: options.desktopSessionCookie } : {}),
      ...(options.shutdownSignal ? { shutdownSignal: options.shutdownSignal } : {}),
    });
    return {
      paths,
      get session() { return controller.getSession(); },
      controller,
      handler,
      // Shutdown must always release the single-instance lock. If flushing the
      // last recovery generation fails, the runtime marker stays unclean so the
      // next launch can still offer whatever complete generation was committed.
      close: () => closePromise ??= (async () => {
        try { await controller.close(); }
        finally { close(); }
      })(),
      createServer: () => http.createServer(handler),
    };
  } catch (error) {
    close();
    throw error;
  }
}
