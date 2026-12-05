import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalWorkspaceJson } from './workspace';

const SourceRefSchema = z.object({
  kind: z.enum(['machine-backup', 'real-nc', 'real-ban', 'real-mpr', 'order-confirmation',
    'measurement', 'trial-assembly', 'user-confirmation']), sourceId: z.string().trim().min(1),
  path: z.string().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), note: z.string().optional(),
}).strict();

export const SampleScopeSchema = z.object({
  furnitureType: z.string().trim().min(1), room: z.string().trim().min(1),
  structure: z.string().trim().min(1),
  purpose: z.enum(['back-panel-9', 'light-channel', 'haitang', 'through-clearance', 'other', 'unknown']),
  evidenceLevel: z.enum(['confirmed-purpose', 'text-and-geometry', 'geometry-only', 'statistical-only', 'unknown']),
  orderId: z.string().trim().min(1), versionId: z.string().trim().min(1),
  sourceRefs: z.array(SourceRefSchema).min(1),
}).strict();
export type SampleScope = z.infer<typeof SampleScopeSchema>;

export const GrooveInstanceSchema = z.object({
  format: z.literal('dsh-groove-instance-v1'),
  grooveId: z.string().trim().min(1), sourceBoardId: z.string().trim().min(1),
  cabinetId: z.string().trim().min(1), requirementId: z.string().trim().min(1),
  revision: z.number().int().nonnegative(), scope: SampleScopeSchema,
  geometry: z.object({
    coordinateSystem: z.literal('ban-native'), nativeFace: z.enum(['A', 'B']),
    start: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    end: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    widthMm: z.number().finite().positive(), depthMm: z.number().finite().positive(),
    boardThicknessMm: z.number().finite().positive(),
    form: z.enum(['recessed', 'through', 'stopped', 'unknown']),
  }).strict(),
  execution: z.object({
    kind: z.enum(['current-ban-mpr', 'router-small-board', 'cut-or-edge', 'other', 'unknown']),
    profileId: z.string().trim().min(1).nullable(), operationId: z.string().trim().min(1).nullable(),
  }).strict(),
  evidence: z.array(SourceRefSchema).min(1),
  state: z.enum(['declared', 'configured', 'invalid', 'stale', 'unknown']),
}).strict().superRefine((slot, ctx) => {
  const g = slot.geometry;
  if (g.start.every((value, index) => value === g.end[index]))
    ctx.addIssue({ code: 'custom', message: 'GROOVE_GEOMETRY：槽起终点不得重合' });
  if (g.form !== 'through' && g.depthMm > g.boardThicknessMm)
    ctx.addIssue({ code: 'custom', message: 'GROOVE_DEPTH：非通透槽深不得超过实际板厚' });
  if (slot.state === 'configured' && (slot.execution.kind === 'unknown' || slot.execution.kind === 'other' || !slot.execution.profileId))
    ctx.addIssue({ code: 'custom', message: 'GROOVE_EXECUTION：未知/其他执行或缺profile不得标configured' });
  if (slot.scope.purpose === 'unknown' && slot.scope.evidenceLevel === 'confirmed-purpose')
    ctx.addIssue({ code: 'custom', message: 'GROOVE_PURPOSE：未知用途不得标confirmed-purpose' });
});
export type GrooveInstance = z.infer<typeof GrooveInstanceSchema>;

export function assertGrooveInstances(raw: unknown): GrooveInstance[] {
  const slots = z.array(GrooveInstanceSchema).parse(raw);
  const ids = new Set<string>();
  for (const slot of slots) {
    if (ids.has(slot.grooveId)) throw new Error(`GROOVE_ID：槽实例ID重复：${slot.grooveId}`);
    ids.add(slot.grooveId);
  }
  return slots;
}

export function grooveContentHash(raw: unknown): string {
  const slots = assertGrooveInstances(raw);
  const normalized = [...slots].sort((a, b) => a.grooveId.localeCompare(b.grooveId));
  return createHash('sha256').update(canonicalWorkspaceJson(normalized)).digest('hex');
}
