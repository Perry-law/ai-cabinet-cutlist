import { describe, it, expect } from 'vitest';
import { labelPrintHtml } from '../adapter/label-print';
import type { LabelBoardInput } from '../adapter/label-gen';

const SHEET = { pageW: 2440, pageH: 1220, material: '暖白', thickness: 18,
  rects: [{ x: 0, y: 0, w: 600, h: 400, active: true, rotated: false }] };
const one = (srcId: string, mc: string | null): LabelBoardInput =>
  ({ srcId, panelName: '侧板', sizeText: '2200*550 *18', edgeText: '↓1↑0←1→1',
    machineCode: mc, sheetNo: '1-1/1', sheet: SHEET, qrUrl: null });

describe('打印文档生成器', () => {
  it('@page 尺寸与纸型一致、一标签一 section、末页 auto', () => {
    const html = labelPrintHtml([one('C1/a', '20990101990001001'), one('C1/b#1', '20990101990002002')]);
    expect(html).toContain('@page{size:80mm 50mm;margin:0}');
    expect((html.match(/<section/g) ?? []).length).toBe(2);       // 页数 == 实例数
    expect(html).toContain(':last-child{break-after:auto;page-break-after:auto}');
    expect(html.match(/break-after:page/g)!.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain('<script');
  });
  it('空批拒绝；同批机床板号重复拒绝（两柜同名板不串码的上游闸）', () => {
    expect(() => labelPrintHtml([])).toThrow(/空/);
    expect(() => labelPrintHtml([one('C1/a', '20990101990001001'), one('C2/a', '20990101990001001')]))
      .toThrow(/重复/);
  });
  it('内部核对标签可整批出（无条码也行），且与生产标签不混编号', () => {
    const html = labelPrintHtml([one('C1/a', null), one('C1/b#1', null)]);
    expect((html.match(/内部核对 · 无机床码/g) ?? []).length).toBe(2);
    expect(html).not.toContain('data-kind="code128"');
  });
  it('单张与批量同函数：单张就是长度 1 的批量', () => {
    const single = labelPrintHtml([one('C1/a', '20990101990001001')]);
    const batch = labelPrintHtml([one('C1/a', '20990101990001001'), one('C1/b#1', '20990101990002002')]);
    expect(batch.startsWith(single.slice(0, single.indexOf('<section')))).toBe(true); // 同头同生成器
  });
});
