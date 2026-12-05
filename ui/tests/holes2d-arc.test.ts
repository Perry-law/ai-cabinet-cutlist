// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { boardSvg } from '../src/holes2d';

const baseBoard = {
  boardId: 'C/top', name: '顶板', material: 'm', L: 450, W: 1500, T: 18, face: 'A' as const,
  holes: [], edgebandBySegment: {}, grainDirection: null,
  outline: { source: 'explicit' as const, rings: [{ ringId: 'R0', kind: 'outer' as const, segments: [
    { segmentId: 'S0', type: 'line' as const, from: [0, 0] as [number, number], to: [1350, 0] as [number, number] },
    { segmentId: 'A0', type: 'arc' as const, from: [1350, 0] as [number, number], to: [1500, 150] as [number, number],
      center: [1350, 150] as [number, number], radius: 150, direction: 'ccw' as const },
    { segmentId: 'S1', type: 'line' as const, from: [1500, 150] as [number, number], to: [1500, 450] as [number, number] },
    { segmentId: 'S2', type: 'line' as const, from: [1500, 450] as [number, number], to: [0, 450] as [number, number] },
    { segmentId: 'S3', type: 'line' as const, from: [0, 450] as [number, number], to: [0, 0] as [number, number] },
  ] }] },
};

describe('2D SVG arc direction', () => {
  it('uses sweep=1 for the evidenced convex ccw corner and sweep=0 for cw', () => {
    const svg = boardSvg(baseBoard);
    expect(svg.querySelector('[data-layer="geometry"] path')!.getAttribute('d')).toContain('A 150 150 0 0 1 1500 150');
    const cw = structuredClone(baseBoard);
    (cw.outline.rings[0]!.segments[1] as any).direction = 'cw';
    expect(boardSvg(cw).querySelector('[data-layer="geometry"] path')!.getAttribute('d')).toContain('A 150 150 0 0 0 1500 150');
  });
});
