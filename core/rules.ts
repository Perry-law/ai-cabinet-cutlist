import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HoleError } from './hole-errors';
import type { HardwareProfile } from './holes';
import type { ConnectionDef } from './module';
import type { ProjectState } from './store';

/** enabled 是规则 ruleId，首条 cam_d12 与其硬件同名。不得把它解释成全部五金默认启用。 */
export interface RulesLibState { enabled: string[]; fingerprint: string | null }
export interface HoleRule {
  ruleId: string; generator: 'cam_triplet'; hardwareProfileId: string; priority: number;
  match: { hardwareProfileId: string };
  evidence: { source: string; status: 'verified' | 'pending' | 'unknown' };
}
export interface RulesContext {
  hardware: ReadonlyMap<string, HardwareProfile>;
  rules: ReadonlyMap<string, HoleRule>;
}
const positive = z.number().finite().positive();
const evidence = z.object({ source: z.string().min(1), status: z.enum(['verified', 'pending', 'unknown']) }).strict();
export const HardwareProfileSchema = z.object({
  hardwareId: z.string().min(1), category: z.enum(['cam', 'hinge_full', 'hinge_half', 'hinge_inset', 'slide', 'shelf_pin']),
  manufacturer: z.string().nullable(), sku: z.string().nullable(),
  nominal: z.object({ cupDiameter: positive, cupDepth: positive }).strict(),
  machining: z.object({ cupDiameter: positive, cupDepth: positive, setback: positive,
    rodDiameter: positive, rodDepth: positive, receiverDiameter: positive, receiverDepth: positive }).strict(),
  applies: z.object({ thicknessMin: positive, thicknessMax: positive }).strict()
    .refine(a => a.thicknessMin <= a.thicknessMax, '板厚适用范围倒置'), evidence,
}).strict();
export const HoleRuleSchema = z.object({ ruleId: z.string().min(1), generator: z.literal('cam_triplet'),
  hardwareProfileId: z.string().min(1), priority: z.number().finite().int(),
  match: z.object({ hardwareProfileId: z.string().min(1) }).strict(), evidence,
}).strict().refine(r => r.match.hardwareProfileId === r.hardwareProfileId, '首版规则的匹配五金须等于引用五金');

// 与 moduleHash 相同的递归排序口径；这里不导入模块文件，也不读取文件系统。
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const object = v as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(k => `${JSON.stringify(k)}:${stableStringify(object[k])}`).join(',')}}`;
}
export class RulesLibMismatchError extends Error {
  constructor(message: string) { super(message); this.name = 'RulesLibMismatchError'; }
}
function dependencies(enabled: readonly string[], context?: RulesContext): { rules: HoleRule[]; hardware: HardwareProfile[] } {
  if (!context) throw new RulesLibMismatchError('规则库缺少显式依赖上下文，禁止隐式读取或接受新内容');
  const rules: HoleRule[] = [], hardware = new Map<string, HardwareProfile>();
  for (const id of [...new Set(enabled)].sort()) {
    const rule = context.rules.get(id);
    if (!rule) throw new RulesLibMismatchError(`规则库缺少规则 ${id}`);
    const validated = HoleRuleSchema.parse(rule);
    if (validated.ruleId !== id) throw new RulesLibMismatchError(`规则键与 ruleId 不一致：${id}`);
    const profile = context.hardware.get(rule.hardwareProfileId);
    if (!profile) throw new RulesLibMismatchError(`规则 ${id} 引用的五金缺失：${rule.hardwareProfileId}`);
    const parsedProfile = HardwareProfileSchema.parse(profile);
    if (parsedProfile.hardwareId !== rule.hardwareProfileId) throw new RulesLibMismatchError(`五金键与 hardwareId 不一致：${rule.hardwareProfileId}`);
    if (rule.generator === 'cam_triplet' && profile.category !== 'cam')
      throw new RulesLibMismatchError(`规则 ${id} 的 cam_triplet 不可使用非 cam 五金`);
    if (rule.evidence.status !== 'verified' || profile.evidence.status !== 'verified')
      throw new RulesLibMismatchError(`规则 ${id} 或五金尚未具备 verified 证据，不可启用`);
    rules.push(validated); hardware.set(profile.hardwareId, parsedProfile);
  }
  return { rules, hardware: [...hardware.values()].sort((a, b) => a.hardwareId < b.hardwareId ? -1 : a.hardwareId > b.hardwareId ? 1 : 0) };
}
export function rulesLibFingerprint(enabled: readonly string[], context: RulesContext): string {
  return createHash('sha1').update(stableStringify(dependencies(enabled, context))).digest('hex').slice(0, 12);
}
export function assertRulesLibCurrent(state: Pick<ProjectState, 'rulesLib'>, context?: RulesContext): void {
  if (state.rulesLib === null) return;
  const { enabled, fingerprint } = state.rulesLib;
  if (enabled.length === 0) {
    if (fingerprint !== null) throw new RulesLibMismatchError('空规则库的指纹必须为 null');
    return;
  }
  let actual: string;
  try { actual = rulesLibFingerprint(enabled, context!); }
  catch (error) {
    if (error instanceof RulesLibMismatchError) throw error;
    throw new RulesLibMismatchError(`规则库依赖非法：${(error as Error).message}`);
  }
  if (actual !== fingerprint) throw new RulesLibMismatchError(`规则库指纹失配：项目 ${fingerprint}，当前 ${actual}；须显式 accept`);
}
export function resolveRule(connection: Pick<ConnectionDef, 'connectionId' | 'hardwareProfileId'>,
  enabled: readonly string[], context: RulesContext): HoleRule | undefined {
  if (!enabled.length) return undefined;
  const matches = dependencies(enabled, context).rules.filter(r => r.match.hardwareProfileId === connection.hardwareProfileId);
  if (!matches.length) return undefined;
  const top = Math.max(...matches.map(r => r.priority)), selected = matches.filter(r => r.priority === top);
  if (selected.length !== 1) throw new HoleError('HOLE_RULE_CONFLICT', `同级规则同时命中：${selected.map(r => r.ruleId).join(', ')}`,
    { connectionId: connection.connectionId, field: 'rulesLib.enabled' });
  return selected[0];
}
