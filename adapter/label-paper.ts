export const LABEL_PAPER_IDS = ['80x50', '60x40'] as const;
export type LabelPaperId = (typeof LABEL_PAPER_IDS)[number];
export const DEFAULT_LABEL_PAPER_ID: LabelPaperId = LABEL_PAPER_IDS[0];

export interface LabelPaper { id: LabelPaperId; wMm: number; hMm: number }

const dimensions: Record<LabelPaperId, readonly [number, number]> = { '80x50': [80, 50], '60x40': [60, 40] };
export const LABEL_PAPERS: readonly LabelPaper[] = Object.freeze(LABEL_PAPER_IDS.map(id =>
  Object.freeze({ id, wMm: dimensions[id][0], hMm: dimensions[id][1] })));

export function resolvePaper(id: string = DEFAULT_LABEL_PAPER_ID): LabelPaper {
  const paper = LABEL_PAPERS.find(value => value.id === id);
  if (!paper) throw new Error(`不支持的标签纸型：${id}（可选 ${LABEL_PAPER_IDS.join('、')}）`);
  return paper;
}

export function paperSizeText(paper: LabelPaper): string {
  return `${paper.wMm}×${paper.hMm} mm`;
}
