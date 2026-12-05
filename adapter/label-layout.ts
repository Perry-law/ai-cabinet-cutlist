// 单位 = 0.1mm（该表坐标最大 264/233，纸 60×40mm = 600×400 单位，故推断如此）。
// LblTypeId：1=静态文字  2=字段值  4=条形码  7=板件排版图。
// 铁律：这是**版式数据**，不改坐标；渲染层只负责把字段填进去。
export type LblType = 'text' | 'field' | 'barcode' | 'layout-image';
export interface LblElement {
  id: number; type: LblType; x: number; y: number; w: number; h: number;
  /** text=原文；field/barcode=字段键；layout-image=说明 */
  content: string; fontSize: number;
}
export interface LblTemplate { modelId: number; name: string; pageW: number; pageH: number; unitMm: number; elements: LblElement[] }

const TYPE: Record<number, LblType> = { 1: 'text', 2: 'field', 3: 'field', 4: 'barcode', 5: 'text', 7: 'layout-image' };

export const LBL_MODEL_2: LblTemplate = {
  modelId: 2, name: '板件标签（60×40）', pageW: 600, pageH: 400, unitMm: 0.1,
  elements: ([
    [921, 4, 3, 3, 77, 30, '条形码', 9],
    [922, 4, 3, 106, 90, 30, '条形码1', 9],
    [923, 1, 2, 37, 38, 14, '板件:', 9],
    [924, 2, 38, 37, 100, 14, '名称', 9],
    [925, 1, 2, 54, 38, 14, '封边:', 9],
    [926, 1, 2, 71, 38, 14, '靠档:', 9],
    [927, 1, 2, 87, 38, 14, '尺寸:', 9],
    [928, 2, 38, 54, 100, 14, '封边箭头', 9],
    [929, 2, 38, 71, 100, 14, '数控钻箭头指向', 9],
    [930, 2, 38, 87, 32, 14, '长度', 9],
    [931, 2, 76, 87, 32, 14, '宽度', 9],
    [932, 2, 114, 87, 32, 14, '厚度', 9],
    [933, 1, 70, 87, 6, 14, '*', 9],
    [934, 1, 108, 87, 6, 14, '*', 9],
    [935, 1, 145, 3, 55, 14, '排版号:', 9],
    [936, 2, 192, 2, 72, 17, '排版序号', 9],
    [937, 7, 155, 22, 61, 211, '板件排版图', 9],
  ] as const).map(([id, t, x, y, w, h, content, fontSize]) => ({
    id, type: TYPE[t as number]!, x, y, w, h, content, fontSize,
  })),
};

/** 字段键 → 渲染值；缺值给空串并在校验里报告，不静默补齐。 */
export type LblFields = Partial<Record<string, string>>;

export function missingFields(t: LblTemplate, fields: LblFields): string[] {
  return t.elements.filter(e => e.type === 'field' && !fields[e.content]).map(e => e.content);
}

/** 校验：元素必须落在纸内（0.1mm 单位），否则版式移植写错了。 */
export function validateTemplate(t: LblTemplate): string[] {
  const issues: string[] = [];
  for (const e of t.elements) {
    if (e.x < 0 || e.y < 0 || e.x + e.w > t.pageW || e.y + e.h > t.pageH)
      issues.push(`元素 ${e.id}「${e.content}」越界：(${e.x},${e.y},${e.w},${e.h}) 超出 ${t.pageW}×${t.pageH}`);
  }
  return issues;
}
