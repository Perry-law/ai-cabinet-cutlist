//           + 装配码(二维码) + A5/排版64 + 一维条码(板号) + 排样缩略图。
// 口径（用户确认）：条码=板号，六面钻核验认它；二维码=装配码，安装用；封边顺序 F/B/L/R。
// 边界：本文件只产数据与文本行；条码/二维码的图形编码不在本模块（仓库无编码器依赖，不私自加）。
export interface LabelData {
  customer: string;        // 客户
  cabinet: string;         // 柜名
  panel: string;           // 板件名
  L: number; W: number; T: number;   // 成品尺寸
  edgeband: { F: number; B: number; L: number; R: number };
  note?: string;           // 备注
  material: string;        // 材质
  color: string;           // 颜色
  assemblyCode: string;    // 装配码（二维码内容）
  sheetNo?: string;        // 排版号，如 64
  boardCode: string;       // 板号（= BAN Code = 条码内容）
  sizeTag?: string;        // 纸张规格，如 A5（实样左上角大字）
}
const num = (v: number): string => {
  if (!Number.isFinite(v) || v <= 0) throw new Error(`标签尺寸必须为正有限数（收到 ${v}）`);
  return String(Math.round(v * 1000) / 1000);
};
const txt = (s: string | undefined): string => (s ?? '').trim();

/** 封边信息行：↓F ↑B ←L →R（用户确认顺序 F/B/L/R） */
export function edgebandText(e: LabelData['edgeband']): string {
  // 封边 0 = 该边不封，是合法值（与尺寸不同，不能套用「必须为正」的校验）
  const v = (n: number): string => {
    if (!Number.isFinite(n) || n < 0) throw new Error(`封边值必须为非负有限数（收到 ${n}）`);
    return String(Math.round(n * 1000) / 1000);
  };
  return `↓${v(e.F)}↑${v(e.B)}←${v(e.L)}→${v(e.R)}`;
}
/** 车间标签的四边标志：有封边为 1，无封边为 0，未核实的数据为 ?。 */
export function labelEdgeFlags(e: Partial<LabelData['edgeband']>): string {
  const flag = (v: number | undefined): string => v === undefined || !Number.isFinite(v) || v < 0 ? '?' : v > 0 ? '1' : '0';
  return `↓${flag(e.F)} ↑${flag(e.B)} ←${flag(e.L)} →${flag(e.R)}`;
}

export function labelFabricationFields(
  srcId: string, panel: { length: number; width: number; thickness: number; grain: 'length' | 'width' | 'free';
    irregularBoardIds?: readonly string[] },
  edges: LabelData['edgeband'], mark: { note: string; irregular: boolean } | undefined, machiningFace: 'A' | 'B' | undefined,
): { sizeText: string; edgeText: string; note: string; irregular: boolean; orientationText: string } {
  const grain = { length: '沿长', width: '沿宽', free: '不限' }[panel.grain];
  return {
    sizeText: [panel.length, panel.width, panel.thickness].map(num).join('×'),
    edgeText: labelEdgeFlags(edges),
    note: mark?.note ?? '',
    irregular: mark?.irregular === true || panel.irregularBoardIds?.includes(srcId) === true,
    orientationText: `${machiningFace ? `加工面 ${machiningFace} · ` : ''}纹向${grain}`,
  };
}

/** 尺寸行：833.5*313 *18（实样写法：长*宽 空格 *厚） */
export function sizeText(d: Pick<LabelData, 'L' | 'W' | 'T'>): string {
  return `${num(d.L)}*${num(d.W)} *${num(d.T)}`;
}
/** 文本块逐行（左栏），顺序与实样一致 */
export function labelTextLines(d: LabelData): string[] {
  if (!txt(d.boardCode)) throw new Error('标签缺板号（条码/核验都以它为准）');
  return [
    `客户: ${txt(d.customer)}`,
    `柜名: ${txt(d.cabinet)}`,
    `板件: ${txt(d.panel)}`,
    `封边: ${sizeText(d)}`,
    `封边信息: ${edgebandText(d.edgeband)}`,
    `备注: ${txt(d.note)}`,
    `材质: ${txt(d.material)}`,
    `颜色: ${txt(d.color)}`,
  ];
}
/** 右栏与底部：装配码/排版号/板号 */
export function labelCodes(d: LabelData): { assemblyCode: string; sheetNo: string; barcodeText: string; sizeTag: string } {
  return {
    assemblyCode: txt(d.assemblyCode),
    sheetNo: txt(d.sheetNo),
    barcodeText: txt(d.boardCode),   // 一维条码内容 = 板号
    sizeTag: txt(d.sizeTag),
  };
}
