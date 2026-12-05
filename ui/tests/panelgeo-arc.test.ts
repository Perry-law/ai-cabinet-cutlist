// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { boardGeometry } from '../src/panelgeo';

const roundedRing = { ringId: 'R0', kind: 'outer' as const, segments: [
  { segmentId: 'S0', type: 'line' as const, from: [0, 0] as [number, number], to: [1350, 0] as [number, number] },
  { segmentId: 'A0', type: 'arc' as const, from: [1350, 0] as [number, number], to: [1500, 150] as [number, number],
    center: [1350, 150] as [number, number], radius: 150, direction: 'ccw' as const },
  { segmentId: 'S1', type: 'line' as const, from: [1500, 150] as [number, number], to: [1500, 450] as [number, number] },
  { segmentId: 'S2', type: 'line' as const, from: [1500, 450] as [number, number], to: [0, 450] as [number, number] },
  { segmentId: 'S3', type: 'line' as const, from: [0, 450] as [number, number], to: [0, 0] as [number, number] },
] };

function crossings(geometry: THREE.BufferGeometry, u: number, v: number): number {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  return new THREE.Raycaster(new THREE.Vector3(u, v, -500), new THREE.Vector3(0, 0, 1))
    .intersectObject(mesh).length;
}

describe('rounded outline true shape', () => {
  it('creates true-shape geometry for a rounded outline', () => {
    const result = boardGeometry({ L: 450, W: 1500, T: 18,
      outline: { source: 'explicit', rings: [roundedRing] } });
    expect(result.trueShape).toBe(true);
    expect(result.reason).toBeUndefined();
    const pos = result.geometry.getAttribute('position');
    expect(Array.from(pos.array).every(Number.isFinite)).toBe(true);
    expect(crossings(result.geometry, 1490 - 750, 10 - 225)).toBe(0);
    expect(crossings(result.geometry, 1300 - 750, 100 - 225)).toBe(2);
  });
});
