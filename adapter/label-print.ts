import JsBarcode from 'jsbarcode';
import { labelSvgString } from './label-gen';
import { resolvePaper } from './label-paper';
import type { LabelBoardInput, LabelGenOptions, LabelPaper } from './label-gen';
import { assertMachineCode } from './job-identity';

const fail = (m: string): never => { throw new Error(`LABEL_PRINT：${m}`); };

/**
 * 离线批量打印文档：一张物理标签一页；无脚本、无远程资源。
 * 单张与批量同核——UI 两个入口都调它，单张即长度 1 的批量。
 */
export function labelPrintHtml(labels: readonly LabelBoardInput[],
  paper: LabelPaper = resolvePaper(), options: LabelGenOptions = {}): string {
  if (!labels.length) fail('标签批次为空');
  const dpi = options.printerDpi ?? 203;
  if (!Number.isInteger(dpi) || dpi < 150 || dpi > 1200) fail('打印分辨率应为 150–1200 的整数 DPI');
  const dotMm = 25.4 / dpi;
  // 生成前闸：同批机床板号唯一（两柜同名板不串码）；贴纸宽 ≥ 最长条码含静区 + 2mm 边距
  const seen = new Set<string>();
  let maxBarcodeMm = 0;
  for (const label of labels) {
    if (label.machineCode === null) continue;             // 内部核对标签不参与编号与宽度闸
    assertMachineCode(label.machineCode);
    if (seen.has(label.machineCode)) fail(`同批机床板号重复：${label.machineCode}`);
    seen.add(label.machineCode);
    const encoded: { encodings?: { data: string }[] } = {};
    JsBarcode(encoded, label.machineCode, { format: 'CODE128', displayValue: false, margin: 0 });
    const bits = encoded.encodings?.map(e => e.data).join('') ?? '';
    if (!bits || !/^[01]+$/.test(bits)) fail('Code128 编码器未返回有效模块');
    const moduleMm = Math.max(2, Math.round(0.25 / dotMm)) * dotMm;
    maxBarcodeMm = Math.max(maxBarcodeMm, (bits.length + 20) * moduleMm);
  }
  if (maxBarcodeMm > 0 && maxBarcodeMm + 2 > paper.wMm)
    fail(`贴纸宽 ${paper.wMm}mm 不够：最长条码含静区 ${maxBarcodeMm.toFixed(2)}mm 加 2mm 边距`);
  const last = labels.length - 1;
  const rendered = labels.map((label, i) => `<section class="label-page"` +
    // 非末页内联分页（与 pilot-labels 样式表同规则），末页交 :last-child 归 auto，不打空页
    (i < last ? ` style="break-after:page;page-break-after:always"` : '') +
    `>${labelSvgString(label, paper, options)}</section>`);
  return labelPrintHeader(paper) + rendered.join('') + '</body></html>';
}

/** Fixed inert shell, also verified by the desktop print boundary. */
export function labelPrintHeader(paper: LabelPaper): string {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>板件标签 · 打印</title><style>' +
    `@page{size:${paper.wMm}mm ${paper.hMm}mm;margin:0}*{box-sizing:border-box}` +
    `html,body{margin:0;padding:0;background:white}` +
    `.label-page{width:${paper.wMm}mm;height:${paper.hMm}mm;overflow:hidden;break-after:page;page-break-after:always}` +
    `.label-page:last-child{break-after:auto;page-break-after:auto}` +
    `.label-page svg{display:block;width:${paper.wMm}mm;height:${paper.hMm}mm}` +
    '</style></head><body>';
}
