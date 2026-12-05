import { evaluate, evaluateBool, FormulaError } from './formula';
import type { CabinetModule, PanelPose } from './module';
import { validatePanelPoses } from './pose';
import { validatePanelOutlines } from './outline';

export interface Panel {
  cabinetId: string; panelId: string; name: string;
  panelIndex: number;               // 在 mod.panels 中的下标（pose 字段级错误定位 panels.{i} 用）
  length: number; width: number; thickness: number;
  material: string; grain: 'length' | 'width' | 'free';
  edgeband: { F: number; B: number; L: number; R: number };
  qty: number;
  irregularBoardIds?: string[]; // 有效轮廓偏离矩形的物理实例
  pose?: PanelPose; // v1.4 结构化位姿（透传，装配语义 M2.5 定案）
}
export interface EvalContext {
  globals: Record<string, number>; edgebandThick: number; edgebandFollow: 0 | 1;
}
export interface PanelIssue { panelId: string; field: string; message: string; }
export class EvalError extends Error {
  constructor(public readonly issues: PanelIssue[]) {
    super(issues.map(i => `${i.panelId} · ${i.field} · ${i.message}`).join('\n'));
    this.name = 'EvalError';
  }
}
export class ConstraintError extends Error {
  constructor(
    message: string,
    public readonly cabinetId?: string,   // 跨字段约束无单字段，给柜体级定位（GPT 二轮 B3）
    public readonly constraintIndex?: number, // 触发约束在模块 constraints 中的下标
    public readonly paramNames?: string[],    // 约束表达式引用的参数名列表
  ) {
    super(message);
    this.name = 'ConstraintError';
  }
}

// 柜体级 scope（spec §2.1 符号表 1–3 级：globals 默认 → params 默认 → ctx.globals → overrides）
// 导出供 T3/T4 复用核对；第 4 级保留符号 [PL]/[PW]/[PT]/[PI]/[PN] 由 pose.ts 在求值时最后注入
export function cabinetScope(
  mod: CabinetModule, overrides: Record<string, number>, ctx: EvalContext,
  cabinetId = '',   // 仅用于参数错误的 panelId 定位；复用方（T3/T4）可不带
): Record<string, number> {
  const values: Record<string, number> = {};
  for (const [k, def] of Object.entries(mod.params)) values[k] = def.default;
  for (const [k, v] of Object.entries(overrides)) {
    const def = mod.params[k];
    if (!def) throw new EvalError([{ panelId: cabinetId, field: `param.${k}`, message: `未知参数 ${k}` }]);
    if (v < def.min || v > def.max)
      throw new EvalError([{ panelId: cabinetId, field: `param.${k}`,
        message: `${def.label}=${v} 超出范围 [${def.min}, ${def.max}]` }]);
    values[k] = v;
  }
  const scope: Record<string, number> = {};
  for (const [k, g] of Object.entries(mod.globals ?? {})) scope[k] = g.default;
  Object.assign(scope, ctx.globals, values);
  return scope;
}

export function evaluateCabinet(
  mod: CabinetModule, cabinetId: string,
  overrides: Record<string, number>, ctx: EvalContext,
): Panel[] {
  if (!Number.isFinite(ctx.edgebandThick) || ctx.edgebandThick < 0)
    throw new EvalError([{ panelId: cabinetId, field: 'edgebandThick',
      message: `封边厚度 ${ctx.edgebandThick} 非有限或为负` }]);
  const scope = cabinetScope(mod, overrides, ctx, cabinetId);

  for (const [i, c] of (mod.constraints ?? []).entries()) {
    let ok: boolean;
    try { ok = evaluateBool(c.expr, scope); }
    catch (e) {
      if (e instanceof FormulaError) throw new EvalError([{ panelId: cabinetId, field: 'constraints', message: `${c.expr}：${e.message}` }]);
      throw e;
    }
    if (!ok) {
      const paramNames = Array.from(c.expr.matchAll(/\[([A-Z][A-Z0-9]*)\]/g), m => m[1]!);
      throw new ConstraintError(c.error, cabinetId, i, paramNames);
    }
  }

  const issues: PanelIssue[] = [];
  const panels: Panel[] = [];
  for (const [i, pd] of mod.panels.entries()) {
    const pid = `${cabinetId}/${pd.id}`;
    const ev = (expr: string, field: string): number => {
      try { return evaluate(expr, scope); }
      catch (e) {
        issues.push({ panelId: pid, field, message: e instanceof FormulaError ? `${e.code}: ${e.message}` : String(e) });
        return NaN;
      }
    };
    const L = ev(pd.size.L, 'size.L');
    const W = ev(pd.size.W, 'size.W');
    const T = ev(pd.thickness, 'thickness');
    if (!(Number.isFinite(L) && L > 0)) issues.push({ panelId: pid, field: 'size.L', message: `成品长 ${L} 非正或非有限` });
    if (!(Number.isFinite(W) && W > 0)) issues.push({ panelId: pid, field: 'size.W', message: `成品宽 ${W} 非正或非有限` });
    if (!(Number.isFinite(T) && T > 0)) issues.push({ panelId: pid, field: 'thickness', message: `厚度 ${T} 非正或非有限` });
    if (issues.length) continue;
    const eb = (s: 0 | 1 | 'follow'): number =>
      s === 1 ? ctx.edgebandThick : s === 'follow' ? (ctx.edgebandFollow ? ctx.edgebandThick : 0) : 0;
    panels.push({
      cabinetId, panelId: pid, name: pd.name, panelIndex: i,
      length: L, width: W, thickness: T,
      material: pd.material, grain: pd.grain,
      edgeband: { F: eb(pd.edgeband.F), B: eb(pd.edgeband.B), L: eb(pd.edgeband.L), R: eb(pd.edgeband.R) },
      qty: pd.qty,
      ...(pd.pose ? { pose: pd.pose } : {}),
    });
  }
  if (issues.length) throw new EvalError(issues);
  // spec §7 二级政策：explicit pose 运行时求值失败与尺寸求值失败同通道抛 EvalError
  // → create/set_param/import/open 全部命令拒绝；view 按柜降级（view.ts 既有 try/catch）
  validatePanelPoses(mod, cabinetId, scope, panels);
  validatePanelOutlines(mod, cabinetId, scope, panels);
  return panels;
}
