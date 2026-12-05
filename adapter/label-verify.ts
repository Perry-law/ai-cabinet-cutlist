import type { NestResult } from '../server/nest';
import { expandedBoardIds } from '../core/panel-instances';
import { cutSize, quantizeMm } from './cutsize';
import { placementGeometryProblems } from './nest-contract';

/**
 * 标签批量生成的内容级核对（spec §2.3）：版本有效性 → 实例多重集 → 逐 placement 几何/材质。
 * 核对通过返回按 组→张→placements 原序拍平的实例序列；任何不符 throw（拒绝不降级）。
 * 匹配键 = srcId 完整实例 ID（含 #i）；panelId 只是聚合源 ID，不做匹配键、不拆 #。
 */
export interface LabelVerifyPanel {
  panelId: string; cabinetId: string; qty: number;
  length: number; width: number; thickness: number; material: string;
  grain: 'length' | 'width' | 'free';
  /** 逐板封边；缺省时回退 input.edgebandThick（存在即以其为准） */
  edgeband?: { F: number; B: number; L: number; R: number };
}
export interface LabelVerifyInput {
  nest: NestResult;
  currentRevision: number;          // latestRevision 语义后的当前项目版本
  currentCutlistHash: string;       // 调用方算好的当前料单 sha256
  currentModuleDeps: Record<string, { version: number; hash: string }>; // view.cabinets 构造
  panels: readonly LabelVerifyPanel[];
  edgebandThick: { F: number; B: number; L: number; R: number }; // 扣封边口径（panel 未给逐板封边时的回退）
}
export interface LabelBatchItem {     // 一批标签的逐实例顺序项（= 排样顺序，不重排）
  srcId: string; groupIndex: number; sheetIndex: number;   // sheetIndex 0 起（原始值）
  sheetNo: string;                    // '<组+1>-<张+1>/<组内张数>'
  placement: NestResult['groups'][number]['sheets'][number]['placements'][number];
}

const fail = (m: string): never => { throw new Error(`LABEL_VERIFY：${m}`); };
const q = quantizeMm;

export function verifyNestForLabels(input: LabelVerifyInput): LabelBatchItem[] {
  const { nest } = input;

  // 前置守卫：null/undefined 或结构缺失必须抛 LABEL_VERIFY（不裸 TypeError）
  if (!nest || typeof nest !== 'object') fail('无排样结果（nest 为空），拒绝生成标签');
  if (!Array.isArray(nest.groups)) fail('排样结果结构非法（groups 缺失），拒绝生成标签');
  for (const g of nest.groups) {
    if (!g || !Array.isArray(g.sheets)) fail(`排样结果结构非法（组 ${g?.material ?? '?'} 缺 sheets），拒绝生成标签`);
    for (const s of g.sheets)
      if (!s || !Array.isArray(s.placements)) fail(`排样结果结构非法（组 ${g.material} 大板 ${s?.index ?? '?'} 缺 placements），拒绝生成标签`);
  }

  // 闸⓪：同组 sheet.index 必须唯一——重复会让拍平项反查大板拿错张（main.ts 按 index find），先于此处直拒
  for (const g of nest.groups) {
    const seen = new Set<number>();
    for (const s of g.sheets)
      if (seen.has(s.index)) fail(`组 ${g.material} 大板 index 重复：${s.index}（同组张序号必须唯一）`);
      else seen.add(s.index);
  }

  // 闸①：格式/基准（旧结果按成品尺寸，不能当开料用）
  if (nest.nestFormat !== 2)
    fail(`排样结果 nestFormat 不符（收到 ${nest.nestFormat ?? '无'}，要求 2）：旧排样按成品尺寸，拒绝生成标签`);
  if (nest.basis !== 'cut-size')
    fail(`排样结果 basis 不符（收到 ${nest.basis ?? '无'}，要求 cut-size）：无法证明 placement 已扣封边，拒绝生成标签`);

  // 闸②：版本/指纹/模块依赖（latestRevision 不包办这些字段）
  if (nest.projectRevision !== input.currentRevision)
    fail(`项目版本不符：排样 r${nest.projectRevision} vs 当前 r${input.currentRevision}（排样已过期，请重新排样）`);
  if (nest.cutlistHash !== input.currentCutlistHash)
    fail(`cutlistHash 不符：排样 ${nest.cutlistHash} vs 当前 ${input.currentCutlistHash}（料单已变，拒绝生成标签）`);
  const depDiff: string[] = [];
  const depIds = new Set([...Object.keys(nest.moduleDeps ?? {}), ...Object.keys(input.currentModuleDeps)]);
  for (const id of depIds) {
    const a = nest.moduleDeps?.[id], b = input.currentModuleDeps[id];
    if (!a || !b || a.version !== b.version || a.hash !== b.hash)
      depDiff.push(`${id}（排样 r${a?.version ?? '无'}/${a?.hash ?? '无'} vs 当前 r${b?.version ?? '无'}/${b?.hash ?? '无'}）`);
  }
  if (depDiff.length) fail(`moduleDeps 不符：${depDiff.join('；')}`);

  // 闸③前：板幅合法性（边界核对的依赖，缺/坏值必须拒，不靠「没板幅就不查」放行）
  const sheet = nest.sheet;
  if (!sheet || !Number.isFinite(sheet.L) || !Number.isFinite(sheet.W) || sheet.L <= 0 || sheet.W <= 0)
    fail(`排样结果缺合法板幅（sheet.L / sheet.W 必须为正有限数，收到 ${sheet ? `${sheet.L}×${sheet.W}` : '无'}）`);

  // 闸③：物理实例多重集全覆盖（匹配键 = srcId 完整实例 ID，含斜杠/中文原样列出）
  const byInstance = new Map<string, LabelVerifyPanel>();
  for (const p of input.panels)
    for (const iid of expandedBoardIds([p])) byInstance.set(iid, p);
  const want = new Map<string, number>();
  for (const iid of expandedBoardIds(input.panels)) want.set(iid, (want.get(iid) ?? 0) + 1);
  const have = new Map<string, number>();
  for (const g of nest.groups) for (const s of g.sheets) for (const p of s.placements)
    have.set(p.srcId, (have.get(p.srcId) ?? 0) + 1);
  const missing: string[] = [], dup: string[] = [], unknown: string[] = [];
  for (const [id, n] of want) {
    const m = have.get(id) ?? 0;
    if (m < n) missing.push(`${id}（排样 ${m} 件/料单 ${n} 件）`);
    else if (m > n) dup.push(`${id}（排样 ${m} 件/料单 ${n} 件）`);
  }
  for (const [id, m] of have) if (!want.has(id)) unknown.push(`${id}×${m}`);
  if (missing.length || dup.length || unknown.length) {
    const parts: string[] = [];
    if (missing.length) parts.push(`缺件：${missing.join('、')}`);
    if (dup.length) parts.push(`多件/重复：${dup.join('、')}`);
    if (unknown.length) parts.push(`料单外 srcId：${unknown.join('、')}`);
    fail(`物理实例多重集不符 —— ${parts.join('；')}`);
  }

  // 闸④：逐 placement 内容核对（材质/厚度与所在 group 一致、开料尺寸、落在大板内、panelId 与 srcId 展开一致）
  const problems: string[] = [];
  for (const [gi, g] of nest.groups.entries()) {
    for (const s of g.sheets) {
      for (const p of s.placements) {
        const panel = byInstance.get(p.srcId);
        if (!panel) continue; // 未知 srcId 已在多重集段报
        if (p.panelId !== panel.panelId || p.cabinetId !== panel.cabinetId)
          problems.push(`${p.srcId} 的 panelId/cabinetId（${p.panelId}/${p.cabinetId}）与 srcId 展开（${panel.panelId}/${panel.cabinetId}）不一致`);
        if (panel.material !== g.material || q(panel.thickness) !== q(g.thickness))
          problems.push(`${p.srcId} 的材质/厚度与所在组不符（${g.material}/${g.thickness} vs 料单 ${panel.material}/${panel.thickness}）`);
        const eb = panel.edgeband ?? input.edgebandThick;
        let cut: { L: number; W: number };
        try { cut = cutSize(panel.length, panel.width, eb); }
        catch (e) { problems.push(`${p.srcId} 开料尺寸非法：${(e as Error).message}`); continue; }
        problems.push(...placementGeometryProblems(p,
          { cutH: q(cut.L), cutW: q(cut.W), grain: panel.grain }, p.srcId));
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !(p.x >= 0) || !(p.y >= 0) || !(q(p.x + p.w) <= q(sheet.L)) || !(q(p.y + p.h) <= q(sheet.W)))
          problems.push(`${p.srcId} 越出大板（x=${p.x} y=${p.y} w=${p.w} h=${p.h}，大板 ${sheet.L}×${sheet.W}）`);
      }
    }
  }
  if (problems.length)
    fail(`placement 内容核对失败：${problems.length} 处 —— ${problems.slice(0, 5).join('；')}${problems.length > 5 ? ' …' : ''}`);

  // 核对通过：按 组→张→placements 原序拍平（不重排），sheetNo 显示值全 1 起
  const items: LabelBatchItem[] = [];
  for (const [gi, g] of nest.groups.entries())
    for (const s of g.sheets)
      for (const p of s.placements)
        items.push({ srcId: p.srcId, groupIndex: gi, sheetIndex: s.index,
          sheetNo: `${gi + 1}-${s.index + 1}/${g.sheets.length}`, placement: p });
  return items;
}
