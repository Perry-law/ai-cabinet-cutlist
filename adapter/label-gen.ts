import JsBarcode from 'jsbarcode';
import QRCode from 'qrcode';
import { assertMachineCode } from './job-identity';

import { resolvePaper, type LabelPaper } from './label-paper';
export { LABEL_PAPERS, resolvePaper, type LabelPaper } from './label-paper';

export interface LabelSheetRect { x: number; y: number; w: number; h: number; active: boolean; rotated: boolean }
export interface LabelSheetInput {      // 与 NestResult 的 sheet/groups 结构相容
  pageW: number; pageH: number; material: string; thickness: number;
  rects: LabelSheetRect[];
  machineAxes?: boolean;                  // 已绑定机床轴，纸上显示 X 向右、Y 向上
}
export interface LabelBoardInput {      // 一块物理实例的全部显示数据
  srcId: string;                        // 完整实例 ID（含 #i），原样保留不截断
  panelName: string;
  sizeText: string; edgeText: string;
  note?: string;
  irregular?: boolean;
  orientationText?: string;
  machineCode: string | null;           // 有持久化映射 = 17 位机床板号；无 = null → 内部核对标签
  sheetNo: string;                      // '<组>-<张>/<共N>'，显示值均 1 起
  ncName?: string;
  ncBlock?: string;
  sheet: LabelSheetInput;
  qrUrl: string | null;                 // 一期恒 null（无二期的 /v/ token）；非 null 才画 QR
}
export interface LabelGenOptions { printerDpi?: number }               // 默认 203

const fail = (m: string): never => { throw new Error(`LABEL_GEN：${m}`); };
const n = (v: number): string => String(Number(v.toFixed(4)));
const esc = (s: string): string => s.replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));

// CJK 全宽、ASCII 0.6 宽的估宽（与 pilot-labels text() 同口径）。
const glyphWidth = (c: string, font: number): number => c.charCodeAt(0) > 255 ? font : font * 0.6;

function fitText(x: number, y: number, font: number, value: string, maxW: number): string {
  const est = [...value].reduce((w, c) => w + glyphWidth(c, font), 0);
  if (est <= maxW) return `<text x="${n(x)}" y="${n(y)}" font-size="${font}">${esc(value)}</text>`;
  if (est * 0.6 > maxW) fail(`文本超出标签区域且压缩超 60% 下限：${value.slice(0, 12)}…`);
  return `<text x="${n(x)}" y="${n(y)}" font-size="${font}" textLength="${n(maxW)}"` +
    ` lengthAdjust="spacingAndGlyphs">${esc(value)}</text>`;
}

function fontForWidth(value: string, maxWidth: number, preferred: number, minimum: number): number {
  const width = [...value].reduce((w, c) => w + glyphWidth(c, 1), 0);
  return Math.max(minimum, Math.min(preferred, Math.floor(maxWidth / (0.6 * width))));
}

function noteLines(note: string, maxWidth: number, font: number): string[] {
  const lines: string[] = [];
  let line = '', width = 0;
  for (const char of `备注：${note}`) {
    const glyph = glyphWidth(char, font);
    if (width + glyph > maxWidth) {
      const carry = /^[，。；：！？、）】》」』]$/.test(char) ? [...line].at(-1) ?? '' : '';
      lines.push(line.slice(0, line.length - carry.length));
      line = carry;
      width = carry ? glyphWidth(carry, font) : 0;
    }
    line += char;
    width += glyph;
  }
  lines.push(line);
  if (lines.length > 3) fail('板件备注超出三行，请压缩文字后再打印');
  return lines;
}

export function labelSvgString(b: LabelBoardInput, paper: LabelPaper = resolvePaper(),
  options: LabelGenOptions = {}): string {
  const selected = resolvePaper(paper.id);
  if (paper.wMm !== selected.wMm || paper.hMm !== selected.hMm) fail(`标签尺寸与纸型不符：${paper.id}`);
  // 版式统一用 400 高的坐标系。80×50 的文字/符号随纸高放大，码元另按物理打印点计算。
  const unitsPerMm = 400 / paper.hMm;
  const pageWidth = paper.wMm * unitsPerMm;
  const extraWidth = pageWidth - 600;
  const largeLabel = paper.id === '80x50';
  const font = largeLabel
    ? { sheet: 23, name: 30, material: 27, dimensions: 34, edge: 28, orientation: 26, note: 26, code: 24, check: 24, id: 18 }
    : { sheet: 21, name: 26, material: 24, dimensions: 30, edge: 25, orientation: 23, note: 24, code: 22, check: 20, id: 16 };
  const thumbTop = largeLabel && b.qrUrl !== null ? 157 : 30;
  const thumbZone = { x: 450 + extraWidth, y: thumbTop, w: 142,
    h: largeLabel ? 375 - thumbTop : 210 };
  const qrZone = { x: thumbZone.x, y: largeLabel ? 8 : 252, size: 140 };
  const barZone = { x: 8, y: 300, w: 432 + extraWidth };
  const dpi = options.printerDpi ?? 203, dotMm = 25.4 / dpi;
  // 输入校验：srcId/字段非空、sheet.rects 恰一个 active、坐标有限
  if (!b.srcId.trim()) fail('缺实例 ID');
  const required = (v: string, f: string): void => {
    if (typeof v !== 'string' || !v.trim() || /[\x00-\x1f\x7f]/.test(v)) fail(`${f} 必须是非空文字`);
  };
  required(b.panelName, '板件名'); required(b.sizeText, '成品尺寸'); required(b.edgeText, '封边');
  required(b.sheetNo, '排版号'); required(b.sheet.material, '材质');
  if (b.ncName !== undefined) required(b.ncName, 'NC文件名');
  if (b.ncBlock !== undefined) required(b.ncBlock, 'NC块号');
  const note = b.note?.trim() ?? '';
  if (note) required(note, '备注');
  if (b.orientationText) required(b.orientationText, '加工面与纹向');
  if (!Number.isFinite(b.sheet.thickness) || b.sheet.thickness <= 0) fail('板厚必须是正有限数');
  if (!Number.isFinite(b.sheet.pageW) || !Number.isFinite(b.sheet.pageH) ||
    b.sheet.pageW <= 0 || b.sheet.pageH <= 0) fail('大板幅面必须是正有限数');
  if (b.sheet.rects.filter(r => r.active).length !== 1) fail('缩略图必须有且仅有一个当前件');
  for (const r of b.sheet.rects) {
    for (const v of [r.x, r.y, r.w, r.h]) if (!Number.isFinite(v)) fail('排样矩形坐标必须是有限数');
    if (r.w <= 0 || r.h <= 0) fail('排样矩形尺寸必须为正');
    if (r.x < 0 || r.y < 0 || r.x + r.w > b.sheet.pageW || r.y + r.h > b.sheet.pageH)
      fail(`排样矩形越出大板：x${r.x} y${r.y} ${r.w}×${r.h}`);
  }
  const dpiSafe = Number.isInteger(dpi) && dpi >= 150 && dpi <= 1200;
  if (!dpiSafe) fail('打印分辨率应为 150–1200 的整数 DPI');
  const parts: string[] = [];
  // 条码区 y 300..395，保留物理静区和整打印点宽。
  if (b.machineCode !== null) {
    assertMachineCode(b.machineCode);
    const encoded: { encodings?: { data: string }[] } = {};
    JsBarcode(encoded, b.machineCode, { format: 'CODE128', displayValue: false, margin: 0 });
    const bits = encoded.encodings?.map(e => e.data).join('') ?? '';
    if (!bits || !/^[01]+$/.test(bits)) fail('Code128 编码器未返回有效模块');
    const moduleMm = Math.max(2, Math.round(0.25 / dotMm)) * dotMm;
    const widthMm = (bits.length + 20) * moduleMm;         // 左右各 10 模块静区
    const barWidthMm = barZone.w / unitsPerMm;
    if (widthMm > barWidthMm) fail(`条码含静区 ${n(widthMm)}mm 超出区净宽 ${n(barWidthMm)}mm`);
    const moduleU = moduleMm * unitsPerMm, widthU = widthMm * unitsPerMm;
    const barcodeX = barZone.x + (barZone.w - widthU) / 2, barcodeY = barZone.y, barcodeH = 72;
    let barPath = '';
    for (let i = 0; i < bits.length;) {
      if (bits[i] !== '1') { i++; continue; }
      let end = i + 1; while (end < bits.length && bits[end] === '1') end++;
      const x = barcodeX + (10 + i) * moduleU, wRun = (end - i) * moduleU;
      barPath += `M${n(x)} ${barcodeY}h${n(wRun)}v${barcodeH}h-${n(wRun)}Z`;
      i = end;
    }
    // 静区白底随条码组先绘制，不被任何后续白底/边框擦掉
    parts.push(`<g data-kind="code128" data-payload="${b.machineCode}" data-quiet-modules="10"` +
      ` data-width-mm="${n(widthMm)}"><rect x="${n(barcodeX)}" y="${barcodeY}" width="${n(widthU)}"` +
      ` height="${barcodeH}" fill="#fff"/><path d="${barPath}" fill="#000"/></g>`);
    const mcEst = [...b.machineCode].reduce((w, c) => w + glyphWidth(c, font.code), 0);
    parts.push(fitText(barZone.x + (barZone.w - mcEst) / 2, largeLabel ? 393 : 388, font.code, b.machineCode, barZone.w));
  } else {
    parts.push(`<g data-kind="internal-check"><text x="8" y="340" font-size="${font.check}"` +
      ` fill="#000">内部核对 · 无机床码</text>${fitText(8, 372, font.id, b.srcId, barZone.w)}</g>`);
  }
  // 左列文字和标识留在条码区 y=300 以上；标识用实心矢量，避免打印设备字体替换。
  const sheetHeading = b.ncBlock ? `大板 ${b.sheetNo} · 块 ${b.ncBlock}` : b.sheetNo;
  parts.push(`<g data-kind="sheet-no">${fitText(8, 25, font.sheet, sheetHeading, 320)}</g>`);
  if (b.ncName) parts.push(`<g data-kind="nc-file">${fitText(8, 44, 15, b.ncName, barZone.w)}</g>`);
  if (note) parts.push('<g data-kind="note-star"><title>有备注</title>' +
    '<path d="M370 7l4 9h10l-8 7 3 10-9-6-9 6 3-10-8-7h10Z"/></g>');
  if (b.irregular) parts.push('<g data-kind="irregular-dot"><title>异形板件</title>' +
    '<path d="M430 20a11 11 0 1 1-22 0 11 11 0 1 1 22 0Z"/></g>');
  const nameFont = fontForWidth(b.panelName, barZone.w, b.ncName ? 26 : font.name, 26);
  const materialFont = fontForWidth(b.sheet.material, barZone.w, font.material, 18);
  parts.push(`<g data-kind="fields">${fitText(8, b.ncName ? 70 : 60, nameFont, b.panelName, barZone.w)}` +
    fitText(8, 95, materialFont, b.sheet.material, barZone.w) + fitText(8, 132, font.dimensions, b.sizeText, barZone.w) +
    fitText(8, 167, font.edge, `封边信息：${b.edgeText}`, barZone.w) +
    (b.orientationText ? fitText(8, 197, font.orientation, b.orientationText, barZone.w) : '') +
    noteLines(note, barZone.w, font.note)
      .map((line, i) => fitText(8, 226 + i * 28, font.note, line, barZone.w)).join('') + '</g>');
  // 80×50 的右列竖放整张大板。横幅仅在画图时顺时针转 90°，已是竖幅则照原方向。
  const rotateSheet = largeLabel && !b.sheet.machineAxes && b.sheet.pageW > b.sheet.pageH;
  const [displayW, displayH] = rotateSheet ? [b.sheet.pageH, b.sheet.pageW] : [b.sheet.pageW, b.sheet.pageH];
  const scale = Math.min(thumbZone.w / displayW, thumbZone.h / displayH);
  const sheetW = displayW * scale, sheetH = displayH * scale;
  const offX = thumbZone.x + (thumbZone.w - sheetW) / 2, offY = thumbZone.y + (thumbZone.h - sheetH) / 2;
  const thumb = [`<rect x="${n(offX)}" y="${n(offY)}" width="${n(sheetW)}" height="${n(sheetH)}"` +
    ` fill="#fff" stroke="#000" stroke-width="1.5"/>`];
  for (const r of b.sheet.rects) {
    const [x, y, w, h] = rotateSheet ? [b.sheet.pageH - (r.y + r.h), r.x, r.h, r.w] : [r.x, b.sheet.machineAxes ? b.sheet.pageH - (r.y + r.h) : r.y, r.w, r.h];
    const px = offX + x * scale, py = offY + y * scale, pw = w * scale, ph = h * scale;
    if (r.active) {
      const thin = Math.min(pw, ph) < 15; // 等比后宽或高 <1.5mm → 描边 0.35mm=3.5 单位
      thumb.push(`<rect data-active="1" x="${n(px)}" y="${n(py)}" width="${n(pw)}" height="${n(ph)}"` +
        ` fill="#000"${thin ? ` stroke="#000" stroke-width="3.5"` : ''}/>`);
    } else {
      thumb.push(`<rect data-active="0" x="${n(px)}" y="${n(py)}" width="${n(pw)}" height="${n(ph)}"` +
        ` fill="#fff" stroke="#000" stroke-width="1"/>`);
    }
    if (r.rotated) thumb.push(`<text x="${n(px + 1)}" y="${n(py + 7)}" font-size="8">↻</text>`);
  }
  if (largeLabel) {
    const caption = '黑色为本件', captionFont = 18;
    thumb.push(fitText(thumbZone.x + (thumbZone.w - caption.length * captionFont) / 2, 394, captionFont, caption, thumbZone.w));
  }
  parts.push(`<g data-kind="thumbnail" data-scale="${n(scale)}">${thumb.join('')}</g>`);
  // 有装配码时，80×50 的装配码位于右侧缩略图上方。
  if (b.qrUrl !== null) {
    if (b.qrUrl.length > 42) fail(`二维码内容超长：payload ${b.qrUrl.length} 字符 > 42 上限（v3/EC M）`);
    const qrCode = QRCode.create(b.qrUrl, { errorCorrectionLevel: 'M' });
    const qrSize = qrCode.modules.size;
    if (qrSize > 29) fail(`二维码矩阵超界：${qrSize}×${qrSize} > 29×29（请缩短 payload）`);
    const preferredDots = Math.max(2, Math.round((3.75 / unitsPerMm) / dotMm));
    const zoneMm = qrZone.size / unitsPerMm;
    const availableDots = Math.floor(zoneMm / ((qrSize + 8) * dotMm));
    const moduleDots = Math.min(preferredDots, availableDots);
    if (moduleDots < 2) fail('二维码含静区超出 QR 区');
    const qrModule = moduleDots * dotMm;
    const qrWidth = (qrSize + 8) * qrModule; // 四模块静区
    const qrUnit = qrModule * unitsPerMm, qrU = qrWidth * unitsPerMm;
    const qrX = qrZone.x + (qrZone.size - qrU) / 2, qrY = qrZone.y + (qrZone.size - qrU) / 2;
    const modules = Array.from(qrCode.modules.data, v => Number(v));
    let qrPath = '';
    for (let y = 0; y < qrSize; y++) for (let x = 0; x < qrSize; x++) {
      if (!modules[y * qrSize + x]) continue;
      const px = qrX + (x + 4) * qrUnit, py = qrY + (y + 4) * qrUnit;
      qrPath += `M${n(px)} ${n(py)}h${n(qrUnit)}v${n(qrUnit)}h-${n(qrUnit)}Z`;
    }
    parts.push(`<g data-kind="qr" data-quiet-modules="4" data-width-mm="${n(qrWidth)}">` +
      `<title>${esc(b.qrUrl)}</title><rect x="${n(qrX)}" y="${n(qrY)}" width="${n(qrU)}" height="${n(qrU)}"` +
      ` fill="#fff"/><path d="${qrPath}" fill="#000"/></g>`);
  }
  const body = parts.join('');
  // 生成后逐元素校验落纸内。
  for (const m of body.matchAll(/ x="(-?[\d.]+)"/g)) {
    const x = Number(m[1]);
    if (x < 0 || x > pageWidth - 8) fail(`元素越出纸面横向边界：x=${m[1]}`);
  }
  for (const m of body.matchAll(/ y="(-?[\d.]+)"/g)) {
    const y = Number(m[1]);
    if (y < 0 || y > 395) fail(`元素越出纸面纵向边界：y=${m[1]}`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${paper.wMm}mm" height="${paper.hMm}mm"` +
    ` viewBox="0 0 ${pageWidth} 400" data-kind="drill-label"><title>${esc(b.srcId)}</title>` +
    `<rect width="${pageWidth}" height="400" fill="#fff"/>` +
    `<g fill="#000" font-family="sans-serif">${body}</g></svg>`;
}
