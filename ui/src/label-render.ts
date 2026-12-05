// 打孔标签渲染薄壳（Task 4）：生成核是共享的 adapter/label-gen（labelSvgString，UI 与服务端同一核）。
// 本文件只做「SVG 字符串 → 当前文档 SVGElement」的解析封装，供孔位核对页内嵌预览。
import { labelSvgString } from '../../adapter/label-gen';
import type { LabelPaper } from '../../adapter/label-paper';
import type { LabelBoardInput } from '../../adapter/label-gen';

/**
 * 使用所选纸型生成标签 SVG 预览。
 */
export function labelSvgElement(b: LabelBoardInput, paper?: LabelPaper): SVGSVGElement {
  const doc = new DOMParser().parseFromString(labelSvgString(b, paper), 'image/svg+xml');
  const parseError = doc.querySelector('parsererror');
  const svg = doc.documentElement;
  if (parseError || !(svg instanceof SVGSVGElement))
    throw new Error(`标签 SVG 解析失败：${parseError?.textContent ?? '生成核输出非法'}`);
  return document.importNode(svg, true) as SVGSVGElement;
}

export interface ThumbRect { x: number; y: number; w: number; h: number; active?: boolean }
export interface DrillLabelData {
  boardCode: string; panelName: string; sizeText: string; edgeText: string;
  sheetNo?: number | string; sheet?: { pageW: number; pageH: number; rects: ThumbRect[] };
  pageMm?: [number, number];
  /** @deprecated 一期不用（qrUrl 由二期 /v/ token 合同接管）。 */
  scanUrl?: string;
  /** @deprecated 一期不用。 */
  qrModules?: (text: string) => { size: number; get: (x: number, y: number) => boolean };
}

/**
 * @deprecated 旧入口兼容转发：内部改走共享生成核，出一期「内部核对标签」（不画生产 Code128，
 * 防止看似合法的假机床码被扫——spec §2.2）。旧调用缺排样数据时用占位缩略图/「未排样」排版号明示。
 * 新代码请直接用 labelSvgElement + adapter/label-gen 的 LabelBoardInput。
 */
export function drillLabelSvg(d: DrillLabelData): SVGSVGElement {
  if (!d.boardCode.trim()) throw new Error('打孔标签缺板号');
  const rects = d.sheet?.rects.length
    ? d.sheet.rects.map(r => ({ x: r.x, y: r.y, w: r.w, h: r.h, active: r.active ?? false, rotated: false }))
    : [{ x: 0, y: 0, w: 600, h: 400, active: true, rotated: false }];
  if (!rects.some(r => r.active)) rects[0] = { ...rects[0]!, active: true };
  const svg = labelSvgElement({
    srcId: d.boardCode, panelName: d.panelName, sizeText: d.sizeText, edgeText: d.edgeText,
    machineCode: null,
    sheetNo: d.sheetNo !== undefined && `${d.sheetNo}` !== '' ? `${d.sheetNo}` : '未排样',
    sheet: { pageW: d.sheet?.pageW ?? 2440, pageH: d.sheet?.pageH ?? 1220,
      material: '未指定材质', thickness: 1, rects },
    qrUrl: null,
  });
  // 本入口的 sheet 材质/板厚是占位值（旧接口没有这两个字段）——缩略图打标防误当排样真值
  svg.querySelector('g[data-kind="thumbnail"]')?.setAttribute('data-placeholder', '1');
  return svg;
}
