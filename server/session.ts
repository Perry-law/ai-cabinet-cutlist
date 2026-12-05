import { loadRulesContext } from '../adapter/rules-loader';
import { RulesLibMismatchError, type RulesContext } from '../core/rules';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CommandSchema, History, type Command, type CommandError } from '../core/commands';
import { EvalError, ConstraintError } from '../core/cabinet';
import { loadModuleDir, type CabinetModule } from '../core/module';
import { emptyProject, type ProjectState } from '../core/store';
import { buildView, type ViewResult } from '../core/view';
import { fromProjectJson, toProjectJson } from '../adapter/exporter';

const NAME_RE = /^[A-Za-z0-9_一-鿿-]+$/;
const assertName = (name: unknown): string => {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.includes('..'))
    throw new Error(`项目名不合法：只允许字母/数字/下划线/中文/连字符，且不含 '..'（收到 ${JSON.stringify(name)}）`);
  return name;
};

const importFail = (e: unknown): { ok: false; error: CommandError } => ({
  ok: false,
  error: { code: 'IMPORT', message: e instanceof Error ? e.message : String(e) },
});

export class Session {
  revision = 0;
  nestResult: { revision: number; data: unknown } | null = null;  // Task 5：revision 推进不清空（旧结果按 revision 判「已过期」，spec §6.2）；新开/导入/打开才重置（§8）
  private history: History;
  readonly projectsDir: string;

  constructor(readonly modulesDir: string, projectsDir?: string,
    readonly rulePaths: { hardwareDir?: string; rulesDir?: string } = {}) {
    this.projectsDir = projectsDir ?? process.env.DSH_MODELER_PROJECTS ?? join(homedir(), 'dsh-modeler-projects');
    this.history = new History(emptyProject());
  }

  private modules(): ReadonlyMap<string, CabinetModule> {
    return loadModuleDir(this.modulesDir);
  }

  rulesContext(): RulesContext {
    return loadRulesContext(this.rulePaths.hardwareDir, this.rulePaths.rulesDir);
  }

  private availableRulesContext(): RulesContext | undefined {
    try { return this.rulesContext(); } catch { return undefined; }
  }

  view(): ViewResult {
    return buildView(this.history.current, this.modules(), this.history, this.revision, this.availableRulesContext());
  }

  /** Production consumers share the full command state; a view is not a lossless project format. */
  snapshot(): ProjectState {
    return structuredClone(this.history.current);
  }

  dispatch(raw: unknown): ViewResult | { ok: false; error: CommandError } {
    const action = (raw as { action?: unknown } | null)?.action;
    // undo/redo 拦截走 History；失败（无可撤销/重做）返回 ok:true 视图不变
    if (action === 'undo' || action === 'redo') {
      const changed = action === 'undo' ? this.history.undo() : this.history.redo();
      if (changed) this.revision++;
      return this.view();
    }
    // 会话级命令：替换整个会话，不进 apply() 纯函数通道（简报特别说明）
    if (action === 'import_project') {
      const parsed = CommandSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        return { ok: false, error: { code: 'BAD_COMMAND', message: issue.message, field: issue.path.join('.') } };
      }
      if (parsed.data.action !== 'import_project') {
        return { ok: false, error: { code: 'BAD_COMMAND', message: '命令形状不符 import_project' } };
      }
      return this.importProject(parsed.data.json);
    }
    if (action === 'new_project') return this.newProject();
    // 常规命令走 History + apply 纯函数通道
    const before = this.history.current;
    const r = this.history.apply(raw as Command, this.modules(), this.availableRulesContext(), { revision: this.revision });
    if (!r.ok) return { ok: false, error: r.error };
    if (this.history.current !== before) this.revision++;
    const v = this.view();
    return r.payload
      ? { ...v, payload: r.payload } as ViewResult & { payload: typeof r.payload }
      : v;
  }

  // 失败保持旧项目不变（fromProjectJson 先全量解析+语义校验，成功才替换）
  importProject(json: string): ViewResult | { ok: false; error: CommandError } {
    let state: ProjectState;
    try { state = fromProjectJson(json, this.modules(), this.availableRulesContext()); }
    catch (e) {
      // R2：语义非法（参数越界/约束/尺寸）→ 结构化报错（与 apply 通道同码同定位），
      // 旧项目、History、revision、排样快照全保留
      if (e instanceof RulesLibMismatchError) return { ok: false, error: { code: 'RULES_LIB_MISMATCH', message: e.message } };
      if (e instanceof EvalError) {
        const first = e.issues[0];
        return { ok: false, error: {
          code: 'EVAL', message: e.message,
          cabinetId: first?.panelId?.split('/')[0], field: first?.field, issues: e.issues,
        } };
      }
      if (e instanceof ConstraintError)
        return { ok: false, error: {
          code: 'CONSTRAINT', message: e.message,
          cabinetId: e.cabinetId, constraintIndex: e.constraintIndex, paramNames: e.paramNames,
        } };
      return importFail(e);
    }
    this.history = new History(state);
    this.revision++; this.nestResult = null;
    return this.view();
  }

  newProject(): ViewResult {
    this.history = new History(emptyProject());
    this.revision++; this.nestResult = null;
    return this.view();
  }

  saveProject(name: string): void {   // 原子替换：先写临时文件再 rename
    const n = assertName(name);
    mkdirSync(this.projectsDir, { recursive: true });
    const target = join(this.projectsDir, `${n}.json`);
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, toProjectJson(this.history.current, this.availableRulesContext()), 'utf8');
    renameSync(tmp, target);
  }

  openProject(name: string): ViewResult | { ok: false; error: CommandError } {
    let n: string;
    try { n = assertName(name); }
    catch (e) { return { ok: false, error: { code: 'BAD_NAME', message: (e as Error).message } }; }
    let json: string;
    try { json = readFileSync(join(this.projectsDir, `${n}.json`), 'utf8'); }
    catch { return { ok: false, error: { code: 'NO_PROJECT', message: `项目 ${n} 不存在` } }; }
    return this.importProject(json);   // 替换 + 清 History + revision+1 + 清排样缓存
  }

  /** Stable, lossless project serialization for workspace dirty/hash metadata. */
  serializeProject(): string {
    return toProjectJson(this.history.current, this.availableRulesContext());
  }

  listProjects(): string[] {
    try {
      return readdirSync(this.projectsDir)
        .filter(f => f.endsWith('.json'))
        .map(f => f.slice(0, -'.json'.length))
        .sort();
    } catch { return []; }
  }
}
