import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { HardwareProfileSchema, HoleRuleSchema, assertRulesLibCurrent, type RulesContext } from '../core/rules';
import { ModuleSchema, loadModuleDir, moduleHash } from '../core/module';
import { resolveProjectModules } from '../core/structure';
import { canonicalWorkspaceJson, type WorkspaceContext } from '../core/workspace';
import { loadRulesContext } from '../adapter/rules-loader';
import type { Session } from './session';

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Uuid = z.string().uuid();
const PendingSchema = z.object({ workspaceId: Uuid, epoch: z.number().int().nonnegative() }).strict();
const RunStateSchema = z.object({
  format: z.literal('dsh-workspace-runs'), version: z.literal(1),
  active: z.object({ workspaceId: Uuid, epoch: z.number().int().nonnegative(), cleanExit: z.boolean() }).strict().nullable(),
  pending: z.array(PendingSchema),
}).strict();
const PointerSchema = z.object({ format: z.literal('dsh-recovery-pointer'), version: z.literal(1), generation: Uuid }).strict();
const ManifestSchema = z.object({
  format: z.literal('dsh-workspace-recovery'), version: z.literal(1),
  workspaceId: Uuid, epoch: z.number().int().nonnegative(), revision: z.number().int().nonnegative(),
  generation: Uuid, createdAt: z.string().datetime(), displayName: z.string().min(1),
  projectHash: Hash, dependencyHash: Hash,
  dependencyFiles: z.array(z.object({ path: z.string().min(1), sha256: Hash }).strict()),
  modules: z.array(z.object({ id: z.string().min(1), version: z.number().int(), moduleHash: z.string().regex(/^[0-9a-f]{12}$/) }).strict()),
  rulesFingerprint: z.string().regex(/^[0-9a-f]{12}$/).nullable(),
}).strict();
type RunState = z.infer<typeof RunStateSchema>;
type Manifest = z.infer<typeof ManifestSchema>;
export interface RecoverySessionPaths { modulesDir: string; hardwareDir: string; rulesDir: string }
export interface RecoverySummary {
  id: string;
  displayName: string | null;
  createdAt: string | null;
  status: 'ready' | 'unavailable';
  reason: string | null;
}
export interface LoadedRecovery {
  manifest: Manifest;
  projectJson: string;
  paths: RecoverySessionPaths;
}
interface RecoveryCapture { session: Session; context: WorkspaceContext; displayName: string }
interface PendingWrite extends RecoveryCapture { firstAt: number; lastAt: number; debounce?: ReturnType<typeof setTimeout>; deadline?: ReturnType<typeof setTimeout> }

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_HARDWARE = join(APP_ROOT, 'hardware');
const DEFAULT_RULES = join(APP_ROOT, 'rules');
const hash = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const projectHash = (json: string): string => hash(canonicalWorkspaceJson(JSON.parse(json)));
const keyOf = (workspaceId: string, epoch: number): string => workspaceId + '/' + epoch;
const idOf = (workspaceId: string, epoch: number): string => workspaceId + '.' + epoch;
const parseId = (id: string): { workspaceId: string; epoch: number } => {
  const match = /^([0-9a-f-]{36})\.(0|[1-9]\d*)$/.exec(id);
  if (!match || !Uuid.safeParse(match[1]).success) throw new WorkspaceRecoveryError('BAD_RECOVERY_ID', '恢复记录编号无效');
  return { workspaceId: match[1]!, epoch: Number(match[2]) };
};

export class WorkspaceRecoveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'WorkspaceRecoveryError'; }
}

function durableWrite(path: string, bytes: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  catch (error) { closeSync(fd); rmSync(path, { force: true }); throw error; }
  closeSync(fd);
}

function atomicWrite(path: string, bytes: string | Buffer): void {
  const temp = path + '.tmp-' + randomUUID();
  try { durableWrite(temp, bytes); renameSync(temp, path); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
}

function safeFiles(dir: string, kind: 'module' | 'hardware' | 'rule', tolerateInvalid = false): Map<string, { file: string; bytes: Buffer }> {
  const out = new Map<string, { file: string; bytes: Buffer }>();
  let names: string[];
  try { names = readdirSync(dir).filter(name => name.endsWith('.json') && !name.startsWith('_')).sort(); }
  catch (error) {
    if (tolerateInvalid) return out;
    throw error;
  }
  for (const file of names) {
    if (basename(file) !== file || file.includes('/') || file.includes('\\')) continue;
    const bytes = readFileSync(join(dir, file));
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString('utf8')); }
    catch {
      if (tolerateInvalid) continue;
      throw new WorkspaceRecoveryError('DEPENDENCY_INVALID', kind + '依赖不是合法JSON：' + file);
    }
    let parsed: z.infer<typeof ModuleSchema> | z.infer<typeof HardwareProfileSchema> | z.infer<typeof HoleRuleSchema>;
    try {
      parsed = kind === 'module' ? ModuleSchema.parse(raw)
        : kind === 'hardware' ? HardwareProfileSchema.parse(raw) : HoleRuleSchema.parse(raw);
    } catch (error) {
      if (tolerateInvalid) continue;
      throw error;
    }
    const id = kind === 'module' ? (parsed as z.infer<typeof ModuleSchema>).id
      : kind === 'hardware' ? (parsed as z.infer<typeof HardwareProfileSchema>).hardwareId
        : (parsed as z.infer<typeof HoleRuleSchema>).ruleId;
    if (out.has(id)) {
      if (tolerateInvalid) continue;
      throw new WorkspaceRecoveryError('DEPENDENCY_INVALID', kind + '依赖ID重复：' + id);
    }
    out.set(id, { file, bytes });
  }
  return out;
}

function selectedDependencies(session: Session, projectJson: string): {
  files: Map<string, Buffer>;
  modules: Manifest['modules'];
  rulesFingerprint: string | null;
} {
  const state = session.snapshot();
  const moduleFiles = safeFiles(session.modulesDir, 'module');
  const library = loadModuleDir(session.modulesDir);
  const resolved = resolveProjectModules(state, library);
  const selectedModules = new Set<string>();
  const moduleDeps: Manifest['modules'] = [];
  for (const cabinetId of state.order) {
    const cabinet = state.cabinets[cabinetId]!;
    const active = resolved.get(cabinet.moduleId);
    if (!active || active.version !== cabinet.moduleVersion || moduleHash(active) !== cabinet.moduleHash)
      throw new WorkspaceRecoveryError('DEPENDENCY_STALE', '柜体“' + cabinetId + '”引用的模块已变化或缺失，未写入恢复副本');
    const baseId = cabinet.structure?.base.moduleId ?? cabinet.moduleId;
    const base = library.get(baseId);
    const expectedHash = cabinet.structure?.base.moduleHash ?? cabinet.moduleHash;
    if (!base || moduleHash(base) !== expectedHash)
      throw new WorkspaceRecoveryError('DEPENDENCY_STALE', '柜体“' + cabinetId + '”的基础模块指纹与当前库不一致，未写入恢复副本');
    selectedModules.add(baseId);
  }
  const files = new Map<string, Buffer>();
  // Preserve the library menus after restore as well as the exact modules used
  // by this project. Used module IDs are separately checked against the project.
  for (const source of moduleFiles.values()) files.set('deps/modules/' + source.file, source.bytes);
  for (const id of [...selectedModules].sort()) {
    const source = moduleFiles.get(id);
    const mod = library.get(id);
    if (!source || !mod) throw new WorkspaceRecoveryError('DEPENDENCY_MISSING', '缺少恢复所需模块：' + id);
    files.set('deps/modules/' + source.file, source.bytes);
    moduleDeps.push({ id, version: mod.version, moduleHash: moduleHash(mod) });
  }

  const rulesDir = session.rulePaths.rulesDir ?? DEFAULT_RULES;
  const hardwareDir = session.rulePaths.hardwareDir ?? DEFAULT_HARDWARE;
  const needsRules = Boolean(state.rulesLib?.enabled.length);
  const ruleFiles = safeFiles(rulesDir, 'rule', !needsRules);
  const hardwareFiles = safeFiles(hardwareDir, 'hardware', !needsRules);
  for (const source of ruleFiles.values()) files.set('deps/rules/' + source.file, source.bytes);
  for (const source of hardwareFiles.values()) files.set('deps/hardware/' + source.file, source.bytes);

  let rulesFingerprint: string | null = null;
  if (state.rulesLib?.enabled.length) {
    const context = loadRulesContext(hardwareDir, rulesDir);
    assertRulesLibCurrent(state, context);
    rulesFingerprint = state.rulesLib.fingerprint;
    const profileIds = new Set<string>();
    for (const ruleId of state.rulesLib.enabled) {
      const rule = context.rules.get(ruleId);
      const source = ruleFiles.get(ruleId);
      if (!rule || !source) throw new WorkspaceRecoveryError('DEPENDENCY_MISSING', '缺少恢复所需孔位规则：' + ruleId);
      profileIds.add(rule.hardwareProfileId);
      files.set('deps/rules/' + source.file, source.bytes);
    }
    for (const profileId of [...profileIds].sort()) {
      const source = hardwareFiles.get(profileId);
      if (!source) throw new WorkspaceRecoveryError('DEPENDENCY_MISSING', '缺少恢复所需五金规格：' + profileId);
      files.set('deps/hardware/' + source.file, source.bytes);
    }
  }
  // Keep the captured serialization tied to the same rule data that was copied.
  if (projectJson.length === 0) throw new WorkspaceRecoveryError('BAD_PROJECT_JSON', '正式项目序列化结果为空');
  return { files, modules: moduleDeps, rulesFingerprint };
}

/** Crash-consistent, immutable per-generation recovery storage and debounce scheduler. */
export class WorkspaceRecovery {
  private readonly root: string;
  private readonly runStatePath: string;
  private readonly appDataDir: string;
  private readonly pending = new Map<string, PendingWrite>();
  private readonly statusListener: (context: WorkspaceContext, status: 'writing' | 'saved' | 'failed', at: string | null, message: string | null) => void;
  private queue: Promise<void> = Promise.resolve();
  private readonly failedKeys = new Set<string>();
  private currentRunId: string | null = null;
  private activeEpoch = 0;

  constructor(appDataDir: string, options: {
    statusListener?: WorkspaceRecovery['statusListener'];
    stageHook?: (stage: string) => void;
  } = {}) {
    this.appDataDir = resolve(appDataDir);
    this.root = join(appDataDir, 'recovery');
    this.runStatePath = join(appDataDir, 'runtime', 'workspace-runs.json');
    this.statusListener = options.statusListener ?? (() => undefined);
    this.stageHook = options.stageHook;
  }

  private readonly stageHook: ((stage: string) => void) | undefined;

  beginRun(workspaceId: string): void {
    const previous = this.readRunState();
    const pending = [...previous.pending];
    if (previous.active && !previous.active.cleanExit) {
      const item = { workspaceId: previous.active.workspaceId, epoch: previous.active.epoch };
      if (!pending.some(candidate => candidate.workspaceId === item.workspaceId && candidate.epoch === item.epoch)) pending.push(item);
    }
    this.currentRunId = workspaceId;
    this.activeEpoch = 0;
    this.writeRunState({ format: 'dsh-workspace-runs', version: 1,
      active: { workspaceId, epoch: 0, cleanExit: false }, pending });
  }

  updateEpoch(context: WorkspaceContext): void {
    if (context.workspaceId !== this.currentRunId) return;
    this.activeEpoch = context.epoch;
    const state = this.readRunState();
    if (!state.active || state.active.workspaceId !== context.workspaceId) return;
    this.writeRunState({ ...state, active: { ...state.active, epoch: context.epoch, cleanExit: false } });
  }

  schedule(capture: RecoveryCapture): void {
    const key = keyOf(capture.context.workspaceId, capture.context.epoch);
    const now = Date.now();
    const old = this.pending.get(key);
    if (old?.debounce) clearTimeout(old.debounce);
    const entry: PendingWrite = old
      ? { ...capture, firstAt: old.firstAt, lastAt: now, ...(old.deadline ? { deadline: old.deadline } : {}) }
      : { ...capture, firstAt: now, lastAt: now };
    entry.debounce = setTimeout(() => void this.flushKey(key), 750);
    if (!old) entry.deadline = setTimeout(() => void this.flushKey(key), 5000);
    this.pending.set(key, entry);
    this.statusListener(capture.context, 'writing', null, null);
  }

  async list(): Promise<RecoverySummary[]> {
    const state = this.readRunState();
    const summaries: RecoverySummary[] = [];
    for (const item of state.pending) {
      const id = idOf(item.workspaceId, item.epoch);
      try {
        const loaded = this.load(id);
        summaries.push({ id, displayName: loaded.manifest.displayName, createdAt: loaded.manifest.createdAt, status: 'ready', reason: null });
      } catch (error) {
        summaries.push({ id, displayName: null, createdAt: null, status: 'unavailable',
          reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return summaries;
  }

  load(id: string): LoadedRecovery {
    const { workspaceId, epoch } = parseId(id);
    if (!this.readRunState().pending.some(item => item.workspaceId === workspaceId && item.epoch === epoch))
      throw new WorkspaceRecoveryError('RECOVERY_NOT_PENDING', '这份恢复记录不属于未正常退出的工作区');
    const folder = join(this.root, workspaceId, String(epoch));
    let pointer: z.infer<typeof PointerSchema>;
    try { pointer = PointerSchema.parse(JSON.parse(readFileSync(join(folder, 'latest.json'), 'utf8'))); }
    catch { throw new WorkspaceRecoveryError('RECOVERY_MISSING', '没有可用的完整恢复版本'); }
    const generationDir = join(folder, pointer.generation);
    let manifest: Manifest;
    try { manifest = ManifestSchema.parse(JSON.parse(readFileSync(join(generationDir, 'manifest.json'), 'utf8'))); }
    catch { throw new WorkspaceRecoveryError('RECOVERY_INVALID', '恢复清单缺失或损坏'); }
    if (manifest.generation !== pointer.generation || manifest.workspaceId !== workspaceId || manifest.epoch !== epoch)
      throw new WorkspaceRecoveryError('RECOVERY_INVALID', '恢复清单身份与指针不一致');
    const projectJson = readFileSync(join(generationDir, 'project.json'), 'utf8');
    if (projectHash(projectJson) !== manifest.projectHash)
      throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '恢复项目JSON校验失败');
    const depMap: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const entry of manifest.dependencyFiles) {
      if (!/^deps\/(modules|rules|hardware)\/[^/\\]+\.json$/.test(entry.path) || entry.path.includes('..'))
        throw new WorkspaceRecoveryError('RECOVERY_INVALID', '恢复清单包含非法依赖路径');
      const bytes = readFileSync(join(generationDir, ...entry.path.split('/')));
      if (hash(bytes) !== entry.sha256) throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '恢复依赖校验失败：' + entry.path);
      depMap[entry.path] = entry.sha256;
    }
    if (hash(canonicalWorkspaceJson(depMap)) !== manifest.dependencyHash)
      throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '恢复依赖集合校验失败');
    const stableDeps = this.materializeDependencySet(generationDir, manifest);
    const moduleDir = stableDeps.modulesDir;
    if (manifest.modules.length) {
      const modules = loadModuleDir(moduleDir);
      for (const item of manifest.modules) {
        const mod = modules.get(item.id);
        if (!mod || mod.version !== item.version || moduleHash(mod) !== item.moduleHash)
          throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '恢复模块指纹失配：' + item.id);
      }
    }
    const hardwareDir = stableDeps.hardwareDir;
    const rulesDir = stableDeps.rulesDir;
    if (manifest.rulesFingerprint !== null) {
      const context = loadRulesContext(hardwareDir, rulesDir);
      const state = JSON.parse(projectJson) as { rulesLib?: { enabled: string[]; fingerprint: string | null } | null };
      if (!state.rulesLib || state.rulesLib.fingerprint !== manifest.rulesFingerprint)
        throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '恢复项目的规则库指纹与清单不一致');
      assertRulesLibCurrent({ rulesLib: state.rulesLib }, context as RulesContext);
    }
    return { manifest, projectJson, paths: { modulesDir: moduleDir, hardwareDir, rulesDir } };
  }

  private materializeDependencySet(generationDir: string, manifest: Manifest): RecoverySessionPaths {
    const cacheRoot = join(this.appDataDir, 'dependencies', manifest.dependencyHash);
    const expectedByDir = new Map<string, string[]>();
    for (const item of manifest.dependencyFiles) {
      const parts = item.path.split('/');
      const dir = parts.slice(0, 2).join('/');
      const names = expectedByDir.get(dir) ?? [];
      names.push(parts[2]!); expectedByDir.set(dir, names);
    }
    const validate = (root: string): void => {
      for (const group of ['deps/modules', 'deps/rules', 'deps/hardware']) {
        const expected = (expectedByDir.get(group) ?? []).sort();
        const actual = existsSync(join(root, group))
          ? readdirSync(join(root, group)).filter(name => name.endsWith('.json')).sort() : [];
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '冻结依赖目录与恢复清单不一致：' + group);
      }
      for (const item of manifest.dependencyFiles) {
        const path = join(root, ...item.path.split('/'));
        if (hash(readFileSync(path)) !== item.sha256)
          throw new WorkspaceRecoveryError('RECOVERY_HASH_MISMATCH', '冻结依赖副本校验失败：' + item.path);
      }
    };
    if (existsSync(cacheRoot)) validate(cacheRoot);
    else {
      const cacheParent = dirname(cacheRoot); mkdirSync(cacheParent, { recursive: true });
      const staging = join(cacheParent, '.staging-' + randomUUID());
      mkdirSync(staging, { recursive: false });
      try {
        for (const item of manifest.dependencyFiles) {
          const source = join(generationDir, ...item.path.split('/'));
          const target = join(staging, ...item.path.split('/'));
          mkdirSync(dirname(target), { recursive: true });
          durableWrite(target, readFileSync(source));
        }
        atomicWrite(join(staging, 'dependency-set.json'), JSON.stringify({
          format: 'dsh-dependency-set', version: 1, dependencyHash: manifest.dependencyHash,
          files: manifest.dependencyFiles,
        }));
        validate(staging);
        try { renameSync(staging, cacheRoot); }
        catch (error) {
          if (!existsSync(cacheRoot)) throw error;
          rmSync(staging, { recursive: true, force: true });
          validate(cacheRoot);
        }
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
      }
    }
    return {
      modulesDir: join(cacheRoot, 'deps', 'modules'),
      rulesDir: join(cacheRoot, 'deps', 'rules'),
      hardwareDir: join(cacheRoot, 'deps', 'hardware'),
    };
  }

  resolve(id: string): void {
    const parsed = parseId(id);
    const state = this.readRunState();
    const pending = state.pending.filter(item => item.workspaceId !== parsed.workspaceId || item.epoch !== parsed.epoch);
    if (pending.length === state.pending.length) throw new WorkspaceRecoveryError('RECOVERY_NOT_PENDING', '恢复记录已处理');
    this.writeRunState({ ...state, pending });
    // The UUID-derived path is owned by this recovery store; never accept a renderer path.
    rmSync(join(this.root, parsed.workspaceId, String(parsed.epoch)), { recursive: true, force: true });
  }

  async close(): Promise<void> {
    await this.flushPending();
    if (this.currentRunId && this.failedKeys.has(keyOf(this.currentRunId, this.activeEpoch))) return;
    if (!this.currentRunId) return;
    const state = this.readRunState();
    if (state.active?.workspaceId === this.currentRunId)
      this.writeRunState({ ...state, active: { ...state.active, epoch: this.activeEpoch, cleanExit: true } });
  }

  async flushPending(): Promise<void> {
    for (const key of [...this.pending.keys()]) await this.flushKey(key);
    await this.queue;
  }

  private async flushKey(key: string): Promise<void> {
    const item = this.pending.get(key);
    if (!item) return;
    this.pending.delete(key);
    if (item.debounce) clearTimeout(item.debounce);
    if (item.deadline) clearTimeout(item.deadline);
    const work = this.queue.then(() => {
      this.writeGeneration(item);
      this.failedKeys.delete(key);
      this.statusListener(item.context, 'saved', new Date().toISOString(), null);
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      this.failedKeys.add(key);
      this.statusListener(item.context, 'failed', null, message);
    });
    this.queue = work;
    await work;
  }

  private writeGeneration(item: RecoveryCapture): void {
    const projectJson = item.session.serializeProject();
    const deps = selectedDependencies(item.session, projectJson);
    const folder = join(this.root, item.context.workspaceId, String(item.context.epoch));
    mkdirSync(folder, { recursive: true });
    const generation = randomUUID();
    const staging = join(folder, '.staging-' + generation);
    const target = join(folder, generation);
    mkdirSync(staging, { recursive: false });
    durableWrite(join(staging, 'project.json'), projectJson);
    this.stageHook?.('project');
    for (const relative of ['deps/modules', 'deps/rules', 'deps/hardware'])
      mkdirSync(join(staging, relative), { recursive: true });
    for (const [relative, bytes] of deps.files) {
      if (!/^deps\/(modules|rules|hardware)\/[^/\\]+\.json$/.test(relative) || relative.includes('..'))
        throw new WorkspaceRecoveryError('DEPENDENCY_INVALID', '依赖文件名不安全');
      durableWrite(join(staging, ...relative.split('/')), bytes);
    }
    this.stageHook?.('dependencies');
    const dependencyFiles = [...deps.files].map(([path, bytes]) => ({ path, sha256: hash(bytes) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const dependencyMap: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const file of dependencyFiles) dependencyMap[file.path] = file.sha256;
    const manifest = ManifestSchema.parse({
      format: 'dsh-workspace-recovery', version: 1,
      workspaceId: item.context.workspaceId, epoch: item.context.epoch, revision: item.context.revision,
      generation, createdAt: new Date().toISOString(), displayName: item.displayName,
      projectHash: projectHash(projectJson), dependencyHash: hash(canonicalWorkspaceJson(dependencyMap)),
      dependencyFiles, modules: deps.modules, rulesFingerprint: deps.rulesFingerprint,
    });
    durableWrite(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
    this.stageHook?.('manifest');
    renameSync(staging, target);
    this.stageHook?.('generation');
    const pointer = PointerSchema.parse({ format: 'dsh-recovery-pointer', version: 1, generation });
    atomicWrite(join(folder, 'latest.json'), JSON.stringify(pointer));
    this.stageHook?.('pointer');
    this.trim(folder, generation);
  }

  private trim(folder: string, keep: string): void {
    const generations = readdirSync(folder).filter(name => Uuid.safeParse(name).success && name !== keep)
      .map(name => {
        try {
          const manifest = ManifestSchema.parse(JSON.parse(readFileSync(join(folder, name, 'manifest.json'), 'utf8')));
          return { name, createdAt: manifest.createdAt, complete: true };
        } catch { return { name, createdAt: '', complete: false }; }
      }).sort((a, b) => Number(b.complete) - Number(a.complete) || b.createdAt.localeCompare(a.createdAt));
    // After the pointer commits, retain at most two older complete candidates;
    // exact-UUID orphan generations are also ours and safe to prune at this point.
    for (const entry of generations.filter((item, index) => !item.complete || index >= 2))
      rmSync(join(folder, entry.name), { recursive: true, force: true });
    for (const name of readdirSync(folder).filter(value => /^\.staging-[0-9a-f-]{36}$/.test(value)))
      rmSync(join(folder, name), { recursive: true, force: true });
  }

  private readRunState(): RunState {
    if (!existsSync(this.runStatePath)) return { format: 'dsh-workspace-runs', version: 1, active: null, pending: [] };
    try { return RunStateSchema.parse(JSON.parse(readFileSync(this.runStatePath, 'utf8'))); }
    catch { throw new WorkspaceRecoveryError('RUN_STATE_CORRUPT', '恢复运行记录损坏，已保留现场；请检查应用数据目录 runtime/workspace-runs.json'); }
  }

  private writeRunState(state: RunState): void {
    atomicWrite(this.runStatePath, JSON.stringify(RunStateSchema.parse(state), null, 2));
  }
}
