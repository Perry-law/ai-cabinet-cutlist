import { z } from 'zod';
import { basename } from 'node:path';
import { EvidenceRefSchema } from './machine-profile';

const FieldEvidenceSchema = z.object({
  status: z.enum(['verified', 'failed', 'notChecked', 'unknown']),
  evidence: z.array(EvidenceRefSchema),
}).strict();

export const GoldSampleSchema = z.object({
  format: z.literal('dsh-gold-sample-v1'),
  sampleId: z.string().trim().min(1),
  role: z.enum(['calibration', 'holdout', 'format-only', 'rejected']),
  order: z.object({
    id: z.string().min(1), name: z.string().min(1), folder: z.string().min(1),
    confirmedBy: z.string().min(1), confirmedAt: z.string().min(1),
  }).strict(),
  versions: z.array(z.object({
    id: z.string().min(1), relation: z.enum(['design', 'change', 'production', 'replenish']),
    evidence: z.array(EvidenceRefSchema).min(1),
  }).strict()).min(1),
  files: z.array(z.object({
    role: z.enum(['cad', 'ban', 'mpr', 'nc', 'label', 'cutlist', 'other']),
    path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), versionId: z.string().min(1),
    pairing: z.object({ basis: z.string().min(1), confirmed: z.boolean(), evidence: z.array(EvidenceRefSchema) }).strict(),
  }).strict()).min(1),
  equipment: z.object({
    device: z.string().min(1), controller: z.string().min(1),
    tools: z.array(z.object({ id: z.string().min(1), diameterMm: z.number().positive().nullable(),
      evidence: z.array(EvidenceRefSchema) }).strict()),
  }).strict(),
  boards: z.array(z.object({
    code: z.string().min(1), name: z.string().min(1), material: z.string().min(1),
    thicknessMm: z.number().positive(), grain: z.string().min(1), evidence: z.array(EvidenceRefSchema),
  }).strict()).min(1),
  concepts: z.array(z.object({
    id: z.string().min(1), kind: z.string().min(1), evidence: z.array(EvidenceRefSchema).min(1),
  }).strict()),
  links: z.array(z.object({
    from: z.string().min(1), to: z.string().min(1), basis: z.string().min(1), versionId: z.string().min(1),
    confirmed: z.boolean(), evidence: z.array(EvidenceRefSchema),
  }).strict()).min(1),
  processes: z.object({
    recognition: FieldEvidenceSchema,
    machining: FieldEvidenceSchema,
    measurement: FieldEvidenceSchema,
    trialAssembly: FieldEvidenceSchema,
  }).strict(),
  unknowns: z.array(z.string().min(1)),
}).strict();
export type GoldSample = z.infer<typeof GoldSampleSchema>;

export function assertGoldSample(raw: unknown, usage?: GoldSample['role']): GoldSample {
  const sample = GoldSampleSchema.parse(raw);
  if (usage && sample.role !== usage) throw new Error(`GOLD_ROLE：样本角色${sample.role}不得用于${usage}`);
  const versionIds = new Set(sample.versions.map(version => version.id));
  for (const file of sample.files) {
    if (!versionIds.has(file.versionId)) throw new Error(`GOLD_VERSION：文件${file.path}引用未登记版本`);
    if (file.pairing.confirmed && !file.pairing.evidence.length)
      throw new Error(`GOLD_EVIDENCE：文件${file.path}缺confirmed配对证据`);
  }
  for (const link of sample.links) {
    if (!versionIds.has(link.versionId)) throw new Error(`GOLD_VERSION：链接${link.from}引用未登记版本`);
    if (link.confirmed && !link.evidence.length) throw new Error(`GOLD_EVIDENCE：链接${link.from}缺confirmed证据`);
  }
  const endpointExists = (endpoint: string) => sample.concepts.some(concept => concept.id === endpoint) ||
    sample.boards.some(board => endpoint === board.code || endpoint.startsWith(board.code + ':'));
  for (const link of sample.links) if (!endpointExists(link.from) || !endpointExists(link.to))
    throw new Error(`GOLD_ENDPOINT：链接端点未登记：${link.from}→${link.to}`);
  for (const [name, field] of Object.entries(sample.processes)) {
    if (field.status === 'verified' && !field.evidence.length) throw new Error(`GOLD_EVIDENCE：${name}标verified但无证据`);
    if ((name === 'recognition' || name === 'machining') && field.status === 'verified' &&
      !field.evidence.some(ref => ['user-confirmation', 'measurement', 'trial-assembly'].includes(ref.kind)))
      throw new Error(`GOLD_FIELD_SCOPE：${name}不能仅凭文件存在标verified，需现场或用户确认`);
  }
  const fileRole = { 'real-ban': 'ban', 'real-mpr': 'mpr', 'real-nc': 'nc' } as const;
  for (const link of sample.links) for (const ref of link.evidence) {
    const role = fileRole[ref.kind as keyof typeof fileRole];
    if (!role) continue;
    const files = sample.files.filter(file => file.role === role &&
      [basename(file.path), basename(file.path).replace(/\.[^.]+$/, '')].includes(ref.sourceId));
    if (files.length !== 1) throw new Error(`GOLD_FILE_PAIRING：链接引用${ref.sourceId}未唯一登记为${role}文件`);
    if (files[0]!.versionId !== link.versionId) throw new Error(`GOLD_VERSION：${ref.sourceId}与链接版本不一致`);
    if (ref.sha256 && ref.sha256 !== files[0]!.sha256) throw new Error(`GOLD_FILE_PAIRING：${ref.sourceId}哈希不一致`);
  }
  if (sample.role === 'calibration' || sample.role === 'holdout') {
    if (sample.files.some(file => !file.pairing.confirmed) || sample.links.some(link => !link.confirmed))
      throw new Error('GOLD_PAIRING：标定/留出样本存在未确认配对');
    const production = sample.versions.filter(version => version.relation === 'production');
    if (!production.length) throw new Error('GOLD_PAIRING：标定/留出样本缺生产版本关系');
    if (production.some(version => !version.evidence.some(ref => ref.kind === 'user-confirmation' || ref.kind === 'order-confirmation')))
      throw new Error('GOLD_EVIDENCE：生产版本缺订单或用户确认');
  }
  return sample;
}
