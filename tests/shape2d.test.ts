import { describe, expect, it } from 'vitest';
import { ringsOverlap, ringsOverlapAt, type Pt } from '../core/shape2d';
const rect = (w: number, h: number): Pt[] => [[0, 0], [w, 0], [w, h], [0, h]];
const notched = (w: number, h: number, nw: number, nh: number): Pt[] =>
  [[0, 0], [w, 0], [w, h], [nw, h], [nw, h - nh], [0, h - nh]];
describe('M4-A4 真实轮廓重叠检测', () => {
  it('完全重合 / 包含 → 重叠', () => {
    expect(ringsOverlap(rect(100, 50), rect(100, 50))).toBe(true);
    expect(ringsOverlapAt(rect(100, 50), rect(10, 10), [40, 20])).toBe(true);
  });
  it('错位 1mm 必须判重叠（旧简化版漏判的正是这一例）', () => {
    expect(ringsOverlapAt(rect(100, 50), rect(100, 50), [99, 0])).toBe(true);
    expect(ringsOverlapAt(rect(100, 50), rect(100, 50), [0, 49.999])).toBe(true);
  });
  it('贴边/共线接触不算重叠（排样里两板贴边合法）', () => {
    expect(ringsOverlapAt(rect(100, 50), rect(100, 50), [100, 0])).toBe(false);
    expect(ringsOverlapAt(rect(100, 50), rect(100, 50), [0, 50])).toBe(false);
    expect(ringsOverlapAt(rect(100, 50), rect(100, 50), [100, 50])).toBe(false);  // 仅点相碰
  });
  it('缺口板：小块正好塞进缺口 → 不重叠；压在缺口边上 → 重叠', () => {
    const a = notched(100, 50, 20, 20);
    const block: Pt[] = [[0, 0], [20, 0], [20, 20], [0, 20]];
    expect(ringsOverlapAt(a, block, [0, 30])).toBe(false);
    expect(ringsOverlapAt(a, block, [5, 30])).toBe(true);
  });
  it('两块同缺口板正对 → 重叠；错开半个缺口 → 仍重叠', () => {
    const a = notched(100, 50, 20, 20);
    expect(ringsOverlapAt(a, a, [0, 30])).toBe(true);
    expect(ringsOverlapAt(a, a, [10, 30])).toBe(true);
  });
  it('T 型接触：一条边端点落在对方边内部且非共线 → 重叠', () => {
    const a = rect(100, 50);
    const b: Pt[] = [[50, 25], [150, 25], [150, 75], [50, 75]];   // 压进去一半
    expect(ringsOverlap(a, b)).toBe(true);
  });
});
