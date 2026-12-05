// 加工朝向：哪一面朝上加工。
//
// 铁律（用户 2026-10-17 定）：
//   **这不是可以算出来的东西，是人工判断。**
//   软件正常会自动设，但实际常常要人工调——单面 PET 板只有一面见光，
//   得按「这块板在成品里哪面朝外」来定，而且口径随工序变（用户原话「看工序，不一定」）。
//
// 所以本模块只做三件事，**不做任何推导**：
//   1. 记录：见光面（visibleFace，事实）与加工面（machiningFace，决定程序）分成两个字段；
//   2. 解析：逐板覆盖 > 整单默认 > 未定；
//   3. 拦截：材质是单面饰面、却没人给定加工面时，抛错挡住导出——不替用户选。
//
// 禁止：`machiningFace = f(visibleFace)`。中间隔着工序决策，写死映射等于程序代判。
// 依据与待办见 docs/adr-0002-machining-face-is-manual.md。
import type { Panel } from './cabinet';
import type { ProjectState } from './store';

/** 加工面：A = 正面，B = 反面。具体哪面朝上由人定。 */
export type MachiningFace = 'A' | 'B';
/** 见光面：只记录事实，不参与推导。`both` = 双面见光（双面 PET）。 */
export type VisibleFace = MachiningFace | 'both';

/** 用于提示用户核对加工面的饰面关键词，匹配时忽略大小写。 */
export const SINGLE_SIDED_FINISH_KEYWORDS = ['肤感', 'pet', '饰面', '烤漆', '木皮'] as const;

/** 材质名是否说明这块板只有一面是饰面。 */
export function isSingleSidedFinish(material: string): boolean {
  const s = material.toLowerCase();
  return SINGLE_SIDED_FINISH_KEYWORDS.some(k => s.includes(k));
}

export interface PanelFaceMark {
  machiningFace?: MachiningFace;
  visibleFace?: VisibleFace;
}

/** 逐板标记（键 = `Panel.panelId`，形如 `柜体id/板件id`）。 */
export type PanelFaceMarks = Record<string, PanelFaceMark>;

/** 加工面：逐板覆盖优先，否则整单默认；都没有就是 `undefined`（未定）。 */
export function machiningFaceOf(panel: Pick<Panel, 'panelId'>, state: ProjectState): MachiningFace | undefined {
  return state.panelFaces?.[panel.panelId]?.machiningFace ?? state.defaultMachiningFace;
}

/** 见光面：只读事实，不参与推导。 */
export function visibleFaceOf(panel: Pick<Panel, 'panelId'>, state: ProjectState): VisibleFace | undefined {
  return state.panelFaces?.[panel.panelId]?.visibleFace;
}

export interface UnresolvedFace {
  panelId: string;
  name: string;
  material: string;
}

/** 需要人工指定加工面、但还没指定的板。只挑单面饰面材质——双饰面/素板不需要这个决定。 */
export function unresolvedFacePanels(panels: readonly Panel[], state: ProjectState): UnresolvedFace[] {
  const out: UnresolvedFace[] = [];
  for (const p of panels) {
    if (!isSingleSidedFinish(p.material)) continue;
    if (machiningFaceOf(p, state) !== undefined) continue;
    out.push({ panelId: p.panelId, name: p.name, material: p.material });
  }
  return out;
}

export class MachiningFaceError extends Error {
  constructor(public readonly panels: UnresolvedFace[]) {
    const list = panels.slice(0, 5).map(p => `${p.panelId}（${p.name} · ${p.material}）`).join('；');
    super(`单面饰面板未指定加工面，拒绝出机床文件：共 ${panels.length} 块 —— ${list}` +
      `${panels.length > 5 ? ' …' : ''}。` +
      '先 set_machining_default 定整单默认面，或用 set_panel_face 逐块改。');
    this.name = 'MachiningFaceError';
  }
}

/**
 * 机床文件导出前的硬门：单面饰面板存在且加工面未定时抛错。
 * **是拒绝，不是警告**——孔打在饰面上无法返修（PET 单面饰面打穿即报废）。
 */
export function assertMachiningFaceResolved(panels: readonly Panel[], state: ProjectState): void {
  const bad = unresolvedFacePanels(panels, state);
  if (bad.length) throw new MachiningFaceError(bad);
}
