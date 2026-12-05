import { z } from 'zod';

/** Request identity for a single live workbench document. */
export const WorkspaceContextSchema = z.object({
  workspaceId: z.string().uuid(),
  epoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
}).strict();
export type WorkspaceContext = z.infer<typeof WorkspaceContextSchema>;

export const WorkspaceMetaSchema = z.object({
  format: z.literal('dsh-workspace-meta'),
  version: z.literal(1),
  context: WorkspaceContextSchema,
  projectId: z.string().uuid().nullable(),
  displayName: z.string(),
  savedBasename: z.string().nullable(),
  dirty: z.boolean(),
  currentProjectHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  documentError: z.object({ code: z.string().min(1), message: z.string() }).strict().nullable(),
  savedProjectHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  recoveryState: z.enum(['idle', 'writing', 'saved', 'failed']),
  recoveryAt: z.string().datetime().nullable(),
  recoveryError: z.string().nullable(),
  busy: z.object({ parse: z.boolean(), nest: z.boolean(), export: z.boolean() }).strict(),
}).strict();
export type WorkspaceMeta = z.infer<typeof WorkspaceMetaSchema>;

export const WorkspaceErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.string().min(1), message: z.string() }).strict(),
}).strict();
export type WorkspaceError = z.infer<typeof WorkspaceErrorSchema>;

/** Stable JSON for hashes: sort object keys recursively, preserve array order. */
export function canonicalWorkspaceJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item !== null && typeof item === 'object') {
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(item as Record<string, unknown>).sort())
        out[key] = normalize((item as Record<string, unknown>)[key]);
      return out;
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}
