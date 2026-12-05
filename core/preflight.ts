import type { NestSettings, ProjectState } from './store';
import type { CabinetModule } from './module';
import type { RulesContext } from './rules';

export type PreflightTarget = 'cutlist' | 'nest' | 'holes' | 'ban' | 'nc' | 'full';
export type CheckStatus = 'pass' | 'fail' | 'notApplicable' | 'notChecked' | 'blocked';
export type Severity = 'error' | 'warning';

export interface PreflightLocation {
  source: 'project' | 'module' | 'evaluation' | 'artifact';
  path?: string[]; // token 数组；含斜杠的 id（如 C1/bottom、C/N）是单个 token，不拆
}
export interface PreflightIssue {
  code: string;                       // 既有原码不改（HOLE_*/MODULE_MISMATCH/RULES_LIB_MISMATCH/…）
  severity: Severity;
  message: string;
  location?: PreflightLocation;
  objectId?: { cabinetId?: string; boardId?: string; connectionId?: string; holeId?: string };
  expected?: unknown;                 // 必须 JSON-safe（runner 统一过 jsonSafe）
  actual?: unknown;
}
export interface PreflightCheckEntry { id: string; status: CheckStatus }

export interface PreflightSnapshot {
  revision: number;
  moduleDeps: Record<string, { version: string; hash: string }>; // moduleId → 版本+内容哈希
  rulesLib: { fingerprint: string | null; enabled: readonly string[] } | null;
  nestSettings: NestSettings;           // structuredClone 的有效值（含 override 合并结果）
}
export interface PreflightReport {
  target: PreflightTarget;
  snapshot: PreflightSnapshot;
  ok: boolean;                        // = errors.length === 0；blocked 必伴随 error issue
  errors: PreflightIssue[];
  warnings: PreflightIssue[];
  checks: PreflightCheckEntry[];
  coverage: { definitions: number; physicalBoards: number; connections: number };
}
export interface PreflightRequest {
  target: PreflightTarget;
  state: ProjectState;
  modules: ReadonlyMap<string, CabinetModule>;
  context?: RulesContext;             // manifest 类检查需要；缺时相关检查 blocked + 显式 error
  revision: number;
  effectiveNestSettings?: NestSettings; // /api/nest 在 runNest 同一合并点传入；缺省 = state.nestSettings
  candidates?: unknown;               // adapter 侧窄化为 PreflightCandidates（core 不 import adapter）
  explicitOperations?: unknown;        // 可信调用方传入本单显式铰杯声明；adapter严格验证，不接受渲染器候选
}
export interface PreflightCheckResult {
  issues: PreflightIssue[];
  status?: 'pass' | 'notChecked';     // 缺省：无 error → pass；可选候选缺失时检查自报 notChecked
}
export interface PreflightCheck {
  id: string;
  targets: readonly PreflightTarget[];               // 与 spec §3 矩阵逐行一致
  needs?: readonly ('panels' | 'manifest' | 'boards')[];   // 必需前提：缺 → blocked + error
  requiresCandidates?: readonly string[];            // 必需候选键：缺 → blocked + error
  run(ctx: unknown): PreflightCheckResult;           // RunCtx 在 adapter/preflight.ts 定义（Task 2）
}

export const jsonSafe = (v: unknown): unknown => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : `非有限数(${String(v)})`;
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v !== null && typeof v === 'object')
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
};

export const loc = (source: PreflightLocation['source'], path?: string[]): PreflightLocation =>
  path ? { source, path } : { source };

export const applicable = (c: PreflightCheck, target: PreflightTarget): boolean =>
  target === 'full' || c.targets.includes(target);

export function makeSnapshot(
  state: ProjectState, revision: number, effectiveNestSettings?: NestSettings,
): PreflightSnapshot {
  const moduleDeps: PreflightSnapshot['moduleDeps'] = {};
  for (const id of state.order) {
    const c = state.cabinets[id]!;
    moduleDeps[c.moduleId] = { version: String(c.moduleVersion), hash: c.moduleHash };
  }
  return {
    revision,
    moduleDeps,
    rulesLib: state.rulesLib
      ? { fingerprint: state.rulesLib.fingerprint, enabled: [...state.rulesLib.enabled] }
      : null,
    nestSettings: structuredClone(effectiveNestSettings ?? state.nestSettings),
  };
}

export const emptyReport = (target: PreflightTarget, snapshot: PreflightSnapshot): PreflightReport => ({
  target, snapshot, ok: true, errors: [], warnings: [], checks: [],
  coverage: { definitions: 0, physicalBoards: 0, connections: 0 },
});
