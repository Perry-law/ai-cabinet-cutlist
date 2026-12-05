import { expect, it } from 'vitest';
import { ModuleSchema } from '../core/module';
import { apply } from '../core/commands';
import { emptyProject } from '../core/store';
import { buildView } from '../core/view';
import { buildCutlist, fromProjectJson, toProjectJson } from '../adapter/exporter';
import { buildHoleManifest } from '../adapter/holes';
import { assertRectangularNcGeometry } from '../adapter/nc-outline-guard';
import { runPreflight } from '../adapter/preflight';

it('参数化圆角经过正式项目入口，3D/单板视图保留真弧，孔、NC、BAN预检阻断', () => {
  const mod = ModuleSchema.parse({ id: 'demo_arc', name: 'Rounded preview demo', version: 1, doc: 'Synthetic preview',
    params: { R: { label: 'R', default: 150, min: 50, max: 160 } },
    panels: [{ id: 'top', name: 'Top', kind: 'shelf', qty: 1, size: { L: '450', W: '600' },
      thickness: '18', material: 'Demo', grain: 'free', edgeband: { F: 0, B: 0, L: 0, R: 0 },
      pose: { center: { x: '300', y: '225', z: '9' }, orient: 'horizontal' },
      outline: { rings: [{ ringId: 'OUTER', kind: 'outer', segments: [
        { segmentId: 'S0', type: 'line', from: [0, 0], to: ['[PW]-[R]', 0] },
        { segmentId: 'A0', type: 'arc', from: ['[PW]-[R]', 0], to: ['[PW]', '[R]'],
          center: ['[PW]-[R]', '[R]'], radius: '[R]', direction: 'ccw' },
        { segmentId: 'S1', type: 'line', from: ['[PW]', '[R]'], to: ['[PW]', '[PL]'] },
        { segmentId: 'S2', type: 'line', from: ['[PW]', '[PL]'], to: [0, '[PL]'] },
        { segmentId: 'S3', type: 'line', from: [0, '[PL]'], to: [0, 0] },
      ] }] } }],
  });
  const modules = new Map([[mod.id, mod]]);
  const context = { hardware: new Map(), rules: new Map() };
  const created = apply(emptyProject(), { action: 'create_cabinet', id: 'DEMO', module: mod.id }, modules, context);
  if (!created.ok) throw new Error(created.error.message);
  const result = apply(created.state, { action: 'set_param', id: 'DEMO', key: 'R', value: 100 }, modules, context);
  if (!result.ok) throw new Error(result.error.message);
  const state = fromProjectJson(toProjectJson(result.state), modules, context);
  const view = buildView(state, modules, { canUndo: false, canRedo: false }, 1, context);
  expect(JSON.stringify(view)).toContain('"radius":100');
  expect(buildCutlist(state, modules, context)[0]!.irregularBoardIds).toEqual(['DEMO/top']);
  expect(() => buildHoleManifest(state, modules, context, { revision: 1, allowPartial: true })).toThrow(/圆弧板/);
  expect(() => assertRectangularNcGeometry(state, modules)).toThrow(/NC_OUTLINE_UNSUPPORTED.*DEMO\/top/);
  for (const target of ['nc', 'ban'] as const) {
    const report = runPreflight({ state, modules, context, revision: 1, target });
    expect(report.ok).toBe(false);
    expect(report.errors.some(error => /UNSUPPORTED_ARC|NC_OUTLINE_UNSUPPORTED/.test(error.code))).toBe(true);
  }
});
