import { z } from 'zod';
import { WorkspaceContextSchema, type WorkspaceContext } from '../core/workspace';
import type { PreflightIssue } from '../core/preflight';
const id = z.string().regex(/^[a-f0-9]{64}$/);
const base = { context: WorkspaceContextSchema };
export const DraftTargetSchema = z.enum(['ban', 'nc', 'both', 'both_labels']);
export type DraftTarget = z.infer<typeof DraftTargetSchema>;
export const ProductionRequestSchema = z.discriminatedUnion('operation', [
  z.object({ ...base, operation: z.literal('importIdentity') }).strict(),
  z.object({ ...base, operation: z.literal('importGrain'), identityId: id }).strict(),
  z.object({ ...base, operation: z.literal('importOperations'), identityId: id }).strict(),
  z.object({ ...base, operation: z.literal('grainTemplate'), identityId: id }).strict(),
  z.object({ ...base, operation: z.literal('export'), target: DraftTargetSchema,
    identityId: id.optional(), grainId: id.optional(), operationsId: id.optional(), firstNcSheet: z.number().int().positive().safe().optional() }).strict(),
]);
export type ProductionRequest = z.infer<typeof ProductionRequestSchema>;
/** Only the trusted main process adds JSON read via native picker, or a chosen directory. */
export const DraftWorkerActionSchema = z.discriminatedUnion('operation', [
  z.object({ ...base, operation: z.literal('importIdentity'), json: z.string().min(1).max(16 * 1024 * 1024) }).strict(),
  z.object({ ...base, operation: z.literal('importGrain'), identityId: id, json: z.string().min(1).max(16 * 1024 * 1024) }).strict(),
  z.object({ ...base, operation: z.literal('importOperations'), identityId: id, json: z.string().min(1).max(16 * 1024 * 1024) }).strict(),
  z.object({ ...base, operation: z.literal('grainTemplate'), identityId: id }).strict(),
  z.object({ ...base, operation: z.literal('export'), target: DraftTargetSchema, identityId: id.optional(),
    grainId: id.optional(), operationsId: id.optional(), firstNcSheet: z.number().int().positive().safe().optional(), outputDir: z.string().min(1) }).strict(),
]);
export type DraftWorkerAction = z.infer<typeof DraftWorkerActionSchema>;
export interface ProductionResult {
  status: 'completed' | 'cancelled' | 'error'; message: string;
  evidenceId?: string; context?: WorkspaceContext; outputDir?: string; files?: string[];
  /** Main saves this review template through its native dialog; it is never an approval. */
  templateJson?: string;
  issues?: PreflightIssue[];
}
