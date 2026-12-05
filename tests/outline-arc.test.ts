import { describe, expect, it } from 'vitest';
import { evaluateCabinet } from '../core/cabinet';
import { arcSweep, evalOutline, pointInRing, validateRings,
  sampleArc, segmentById, type EvaluatedArcSegment, type EvaluatedRing } from '../core/outline';
import type { CabinetModule } from '../core/module';

const arc: EvaluatedArcSegment = {
  segmentId: 'A0', type: 'arc', from: [850, 0], to: [1000, 150],
  center: [850, 150], radius: 150, direction: 'ccw',
};
const ring: EvaluatedRing = { ringId: 'R0', kind: 'outer' as const, segments: [
  { segmentId: 'L0', type: 'line' as const, from: [0, 0], to: [850, 0] }, arc,
  { segmentId: 'L1', type: 'line' as const, from: [1000, 150], to: [1000, 450] },
  { segmentId: 'L2', type: 'line' as const, from: [1000, 450], to: [0, 450] },
  { segmentId: 'L3', type: 'line' as const, from: [0, 450], to: [0, 0] },
]};

describe('quarter arc', () => {
  it('keeps exact native geometry and accepts the rounded ring', () => {
    expect(arcSweep(arc)).toBeCloseTo(Math.PI / 2, 7);
    expect(validateRings({ rings: [ring], source: 'explicit' })).toEqual([]);
    expect(pointInRing([999, 1], ring)).toBe(false);
    expect(pointInRing([900, 100], ring)).toBe(true);
  });
  it('rejects wrong radius, non-quarter, non-tangent and inner arcs', () => {
    for (const bad of [
      { ...arc, radius: 149 }, { ...arc, direction: 'cw' as const },
      { ...arc, to: [1000, 151] as [number, number] },
    ]) expect(validateRings({ rings: [{ ...ring, segments: ring.segments.map(s => s.segmentId === 'A0' ? bad : s) }], source: 'explicit' }).join()).toMatch(/弧|相切|半径/);
    const inner = { ...ring, ringId: 'R1', kind: 'inner' as const };
    expect(validateRings({ rings: [ring, inner], source: 'explicit' }).join()).toMatch(/内环圆弧/);
  });
  it('扫描线穿过 line↔arc 公共顶点时每个顶点只计一次（两端的 junction）', () => {
    // A0→L1 顶点 (1000,150)：弧端点与相邻 line 端点重合，不得双重计数
    expect(pointInRing([900, 150], ring)).toBe(true);
    expect(pointInRing([950, 150], ring)).toBe(true);
    expect(pointInRing([999, 150], ring)).toBe(true);
    expect(pointInRing([1000, 150], ring)).toBe(true); // 顶点本身在边界上（包含语义）
    // 同一 junction 上下微扰的奇偶必须一致
    for (const x of [900, 950, 999]) {
      expect(pointInRing([x, 149], ring)).toBe(true);
      expect(pointInRing([x, 151], ring)).toBe(true);
    }
    // L0→A0 顶点 (850,0)：切点双根情形；顶点右侧为环外，左侧落在底边边界上
    expect(pointInRing([900, 0], ring)).toBe(false);
    expect(pointInRing([500, 0], ring)).toBe(true); // 底边边界（包含语义）
    expect(pointInRing([900, 1], ring)).toBe(false);
    expect(pointInRing([800, 1], ring)).toBe(true);
  });
});

// PW=1000/PL=450/R=150 公式求值；R 改 100 后弧原生几何随动。
const ctx = { globals: {}, edgebandThick: 1, edgebandFollow: 1 as const };
const roundedMod = (defaultR: number): CabinetModule => ({
  id: 'rounded_t', name: 't', doc: 't', version: 1,
  params: { R: { label: '圆角半径', default: defaultR, min: 1, max: 449 } }, globals: {},
  panels: [{ id: 'rounded1', name: '圆角板', thickness: '18', material: 'm',
    size: { L: '450', W: '1000' }, grain: 'length', edgeband: { F: 1, B: 0, L: 0, R: 0 }, qty: 1,
    outline: { rings: [{ ringId: 'R0', kind: 'outer', segments: [
      { segmentId: 'L0', type: 'line', from: [0, 0], to: ['[PW]-[R]', 0] },
      { segmentId: 'A0', type: 'arc', from: ['[PW]-[R]', 0], to: ['[PW]', '[R]'],
        center: ['[PW]-[R]', '[R]'], radius: '[R]', direction: 'ccw' },
      { segmentId: 'L1', type: 'line', from: ['[PW]', '[R]'], to: ['[PW]', '[PL]'] },
      { segmentId: 'L2', type: 'line', from: ['[PW]', '[PL]'], to: [0, '[PL]'] },
      { segmentId: 'L3', type: 'line', from: [0, '[PL]'], to: [0, 0] },
    ] }] } }],
} as unknown as CabinetModule);
const flat = { length: 450, width: 1000, thickness: 18, panelId: 'C/rounded1', panelIndex: 0 };

describe('圆弧公式求值与随动', () => {
  it('PW=1000/PL=450/R=150：evalOutline 求出精确原生 center/radius/direction', () => {
    const out = evalOutline(roundedMod(150).panels[0]!, flat, { R: 150 });
    expect(segmentById(out, 'A0')).toEqual({
      segmentId: 'A0', type: 'arc', from: [850, 0], to: [1000, 150],
      center: [850, 150], radius: 150, direction: 'ccw',
    });
    expect(validateRings(out)).toEqual([]);
  });
  it('R 改为 100：原生圆弧 center/radius/direction 随动，整环仍合法', () => {
    const mod = roundedMod(100);
    const out = evalOutline(mod.panels[0]!, flat, { R: 100 });
    expect(segmentById(out, 'A0')).toEqual({
      segmentId: 'A0', type: 'arc', from: [900, 0], to: [1000, 100],
      center: [900, 100], radius: 100, direction: 'ccw',
    });
    expect(validateRings(out)).toEqual([]);
    expect(evaluateCabinet(mod, 'C', { R: 100 }, ctx)).toHaveLength(1);
    const viaCabinet = evalOutline(mod.panels[0]!, evaluateCabinet(roundedMod(150), 'C', { R: 150 }, ctx)[0]!, { R: 150 });
    expect(segmentById(viaCabinet, 'A0')).toMatchObject({ center: [850, 150], radius: 150, direction: 'ccw' });
  });
  it('sampleArc 仅服务 UI：点数按 2*acos(1-error/R) 步进，不替代原生参数', () => {
    const s = segmentById(evalOutline(roundedMod(150).panels[0]!, flat, { R: 150 }), 'A0') as EvaluatedArcSegment;
    const pts = sampleArc(s);
    const step = 2 * Math.acos(1 - 0.05 / 150);
    expect(pts).toHaveLength(Math.ceil((Math.PI / 2) / step) + 1);
    expect(pts[0]).toEqual(s.from);
    expect(pts[pts.length - 1]).toEqual(s.to);
    for (const p of pts)
      expect(Math.abs(Math.hypot(p[0] - s.center[0], p[1] - s.center[1]) - s.radius)).toBeLessThanOrEqual(1e-9);
    // 原生参数仍在段上，未被显示点列替换
    expect(s).toMatchObject({ center: [850, 150], radius: 150, direction: 'ccw' });
    expect(s).not.toHaveProperty('points');
  });
});
