import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalWorkspaceJson } from '../core/workspace';
import { NativeTransformSchema } from '../core/module';
import { NcCoordinatesSchema, type NcMachineFrame } from './nc-machine-frame';

export const EvidenceStatusSchema = z.enum(['verified', 'legacy-candidate', 'unknown', 'notApplicable']);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const EvidenceRefSchema = z.object({
  kind: z.enum(['machine-backup', 'real-nc', 'real-ban', 'real-mpr', 'order-confirmation', 'measurement', 'trial-assembly', 'user-confirmation']),
  sourceId: z.string().trim().min(1),
  path: z.string().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  note: z.string().optional(),
}).strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

const valueEvidence = <T extends z.ZodTypeAny>(value: T) => z.object({
  status: EvidenceStatusSchema,
  value: value.nullable(),
  evidence: z.array(EvidenceRefSchema),
}).strict();

export const MachineProfileSchema = z.object({
  format: z.literal('dsh-machine-profile-v1'),
  id: z.string().trim().min(1),
  status: z.enum(['verified', 'legacy-candidate']),
  deviceKind: z.enum(['lnc-router', 'six-sided-drill']),
  controller: z.object({ name: z.string().min(1), version: z.string().min(1), revision: z.string().min(1), evidence: z.array(EvidenceRefSchema) }).strict(),
  operations: z.array(z.enum(['rectangle-cut', 'ban'])).min(1),
  ncCoordinates: z.object({ value: NcCoordinatesSchema, evidence: z.array(EvidenceRefSchema).min(1) }).strict().optional(),
  tools: z.array(z.object({
    toolId: z.string().min(1), compensationId: z.string().min(1),
    diameterMm: valueEvidence(z.number().finite().positive()),
  }).strict()).min(1),
  modal: z.object({
    coordinates: valueEvidence(z.string().min(1)),
    units: valueEvidence(z.string().min(1)),
    workCoordinateSystem: valueEvidence(z.string().min(1)),
    plane: valueEvidence(z.string().min(1)),
    zZero: valueEvidence(z.string().min(1)),
    origin: valueEvidence(z.string().min(1)),
  }).strict(),
  motion: z.object({
    safeZ: valueEvidence(z.number().finite()),
    approachZ: valueEvidence(z.number().finite()),
    transitionZ: valueEvidence(z.number().finite()),
    cutZ: valueEvidence(z.number().finite()),
    feedApproach: valueEvidence(z.number().finite().positive()),
    feedPlunge: valueEvidence(z.number().finite().positive()),
    feedCut: valueEvidence(z.number().finite().positive()),
    feedEnd: valueEvidence(z.number().finite().positive()),
    spindle: valueEvidence(z.number().finite().positive()),
  }).strict(),
  mCodes: z.array(z.object({ code: z.string().min(1), evidence: z.array(EvidenceRefSchema) }).strict()).min(1),
  evidence: z.array(EvidenceRefSchema).min(1),
}).strict().refine(p => !p.ncCoordinates || p.deviceKind === 'lnc-router', 'NC坐标配置只用于开料机');
export type MachineProfile = z.infer<typeof MachineProfileSchema>;

export const MachineOperationSchema = z.object({
  format: z.literal('dsh-machine-operation-v1'),
  operationId: z.string().trim().min(1),
  kind: z.enum(['rectangle-cut', 'ban']),
  sourceBoardId: z.string().trim().min(1),
  requirementId: z.string().trim().min(1).nullable(),
  profileId: z.string().trim().min(1),
  profileSha256: z.string().regex(/^[a-f0-9]{64}$/),
  profileRevision: z.string().min(1),
  verification: z.enum(['verified', 'legacy-candidate', 'blocked']),
  evidence: z.array(EvidenceRefSchema).min(1),
  toolDiameterMm: z.number().finite().positive().nullable(),
  thicknessMm: z.number().finite().positive(),
  nativeFaces: z.array(z.enum(['A', 'B', 'L', 'R', 'D', 'U'])).min(1).nullable(),
  nativeTransform: NativeTransformSchema.nullable(),
}).strict();
export type MachineOperation = z.infer<typeof MachineOperationSchema>;

export function machineProfileHash(profile: unknown): string {
  return createHash('sha256').update(canonicalWorkspaceJson(MachineProfileSchema.parse(profile))).digest('hex');
}

function incomplete(message: string): never { throw new Error(`MACHINE_PROFILE_INCOMPLETE：${message}`); }

export function assertOperationProfile(rawOperation: unknown, rawProfile: unknown): 'verified' | 'legacy-candidate' {
  const operation = MachineOperationSchema.parse(rawOperation), profile = MachineProfileSchema.parse(rawProfile);
  const expectedKind = profile.deviceKind === 'lnc-router' ? 'rectangle-cut' : 'ban';
  if (operation.profileId !== profile.id || operation.profileSha256 !== machineProfileHash(profile) ||
    operation.profileRevision !== profile.controller.revision || operation.kind !== expectedKind ||
    !profile.operations.includes(operation.kind)) throw new Error('OPERATION_PROFILE：操作类型、设备ID/hash/revision不匹配');
  if (operation.verification === 'blocked') incomplete(`操作已被阻断：${operation.operationId}`);
  if (operation.verification !== profile.status) throw new Error('OPERATION_PROFILE：legacy与verified状态不得互相冒充');
  const fileEvidence = operation.kind === 'rectangle-cut' ? 'real-nc' : 'real-ban';
  if (!operation.evidence.some(ref => ref.kind === fileEvidence) ||
    operation.evidence.some(ref => ['real-nc', 'real-ban', 'real-mpr'].includes(ref.kind) && ref.kind !== fileEvidence))
    throw new Error('OPERATION_PROFILE：操作缺本设备文件证据或使用了跨设备证据');

  const required: { status: EvidenceStatus; value: unknown; evidence: EvidenceRef[] }[] = operation.kind === 'rectangle-cut'
    ? [...profile.tools.map(tool => tool.diameterMm), ...Object.values(profile.modal), ...Object.values(profile.motion)]
    : [profile.modal.coordinates, profile.modal.units, profile.modal.plane, profile.modal.zZero];
  required.push(...profile.mCodes.map(item => ({ status: item.evidence.length ? 'verified' as const : 'unknown' as const,
    value: item.code, evidence: item.evidence })));
  for (const item of required) {
    if (item.status === 'unknown' || item.value === null) incomplete(`操作${operation.operationId}缺少关键设备参数`);
    if (item.status === 'notApplicable' && !item.evidence.length) incomplete('notApplicable缺不适用依据');
    if (item.status === 'verified' && !item.evidence.length) incomplete('verified参数缺证据');
  }
  if (operation.kind === 'ban' && !operation.nativeFaces?.length) incomplete('BAN缺实际原生加工面');
  if (operation.kind === 'rectangle-cut' && operation.nativeFaces !== null)
    throw new Error('OPERATION_PROFILE：矩形开料不得冒充BAN原生面');
  if (operation.toolDiameterMm !== null && !profile.tools.some(tool => tool.diameterMm.value === operation.toolDiameterMm))
    throw new Error('OPERATION_PROFILE：实际刀径与profile不符');
  if (profile.status === 'verified' && required.some(item => item.status === 'legacy-candidate')
    ) incomplete('含历史候选参数的整包不得标verified');
  return operation.verification;
}

export function ncMachineOf(profile: MachineProfile): Omit<NcMachineFrame, 'stockOrigin'> | undefined {
  return profile.ncCoordinates ? { profileId: profile.id, profileSha256: machineProfileHash(profile),
    coordinates: profile.ncCoordinates.value } : undefined;
}
