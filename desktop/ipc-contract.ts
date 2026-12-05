import { z } from 'zod';
import { LABEL_PAPER_IDS } from '../adapter/label-paper';
import { WorkspaceContextSchema } from '../core/workspace';
import { DraftWorkerActionSchema, type ProductionRequest, type ProductionResult } from './production-contract';

export const DESKTOP_IPC = {
  appInfo: 'dsh:desktop-app-info',
  chooseProjectFile: 'dsh:choose-project-file',
  printLabels: 'dsh:print-labels',
  downloadStatus: 'dsh:download-status',
  production: 'dsh:production-draft',
} as const;

export const LabelPrintRequestSchema = z.object({
  kind: z.literal('dsh-label-print-v1'), paperId: z.enum(LABEL_PAPER_IDS),
  html: z.string().min(1).max(32 * 1024 * 1024),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  pageCount: z.number().int().min(1).max(10000),
  context: WorkspaceContextSchema,
}).strict();
export type LabelPrintRequest = z.infer<typeof LabelPrintRequestSchema>;
export type NativeActionResult = { status: 'completed' | 'cancelled' | 'error'; message: string };
export type ProjectFileResult = { status: 'selected'; name: string; text: string } | NativeActionResult;
export interface DesktopBridge {
  getAppInfo(): Promise<DesktopAppInfo>;
  chooseProjectFile(): Promise<ProjectFileResult>;
  printLabels(document: LabelPrintRequest): Promise<NativeActionResult>;
  productionDraft?(request: ProductionRequest): Promise<ProductionResult>;
  onDownloadStatus(listener: (result: NativeActionResult) => void): () => void;
}

export const DESKTOP_COOKIE_NAME = 'dsh_desktop_session';

export const WorkerStartSchema = z.object({
  type: z.literal('start'),
  appRoot: z.string().min(1),
  uiRoot: z.string().min(1),
  appDataDir: z.string().min(1),
  projectsDir: z.string().min(1),
  sessionToken: z.string().uuid(),
  bundledRuntime: z.boolean().default(false),
}).strict();

export const WorkerCommandSchema = z.discriminatedUnion('type', [
  WorkerStartSchema,
  z.object({ type: z.literal('shutdown') }).strict(),
  z.object({ type: z.literal('production'), requestId: z.string().uuid(), action: DraftWorkerActionSchema }).strict(),
]);

export const WorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), port: z.number().int().min(1).max(65535),
    runtime: z.object({ node: z.string(), electron: z.string() }).strict().optional() }).strict(),
  z.object({ type: z.literal('start-error'), message: z.string().min(1).max(2000) }).strict(),
  z.object({ type: z.literal('runtime-error'), message: z.string().min(1).max(2000) }).strict(),
  z.object({ type: z.literal('stopped') }).strict(),
  z.object({ type: z.literal('production-result'), requestId: z.string().uuid(), result: z.unknown() }).strict(),
]);

export interface DesktopAppInfo {
  appId: 'local.dsh.modeler';
  productName: 'DSH拆单工作台';
  version: string;
  platform: NodeJS.Platform;
  architecture: string;
  mode: 'development' | 'packaged';
  capabilities: { unifiedWorkspace: true; embeddedPython: boolean; nativeProductionExport: boolean };
}
