import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalWorkspaceJson } from '../core/workspace';
import { toProjectJson } from './exporter';
import type { ProjectState } from '../core/store';
import { evalCtxOf } from '../core/store';
import type { CabinetModule } from '../core/module';
import { resolveProjectModules } from '../core/structure';
import type { RulesContext } from '../core/rules';
import { buildBoardMaterials, type BoardGeometry } from '../core/connections';
import { buildHoleManifest, type HoleExportManifest } from './holes';
import { appendPilotFaceHoles } from './pilot-operations';

const text = z.string().trim().min(1).max(2000);
/** Local declaration: operations remain tied to module requirements, manual steps are not machine instructions. */
export const ExplicitOperationsSchema = z.object({
  format: z.literal(1), projectHash: z.string().regex(/^[a-f0-9]{64}$/),
  orderName: text.optional(), // 显式来源，禁止从板名或订单号猜测
  operations: z.array(z.object({ id: text, boardId: text, face: z.enum(['A', 'B']),
    x: z.number().finite(), y: z.number().finite(), diameter: z.number().finite().positive(),
    depth: z.number().finite().positive(), evidence: text, requirementId: text,
    requirementKind: z.literal('hinge_cup') }).strict()).min(1).max(1000),
  manual: z.array(z.object({ id: text, quantity: z.number().int().positive().optional(), process: text }).strict()).max(1000),
}).strict().superRefine((data, ctx) => {
  for (const field of ['operations', 'manual'] as const) {
    const ids = new Set<string>();
    for (const item of data[field]) {
      if (ids.has(item.id)) ctx.addIssue({ code: 'custom', path: [field], message: `重复ID：${item.id}` });
      ids.add(item.id);
    }
  }
});
export type ExplicitOperations = z.infer<typeof ExplicitOperationsSchema>;

/** Without an explicitly supplied bundle this is exactly the original strict manifest path.
 * With a bundle every unresolved requirement must be an explicitly specified hinge-cup requirement,
 * with exactly matching board/face/coordinates/dimensions/quantity. Geometry is checked again. */
export function prepareHoleManifest(state: ProjectState, library: ReadonlyMap<string, CabinetModule>,
  context: RulesContext, revision: number, raw?: unknown): HoleExportManifest {
  if (raw === undefined) return buildHoleManifest(state, library, context, { revision });
  const data = ExplicitOperationsSchema.parse(raw);
  const currentHash = createHash('sha256').update(canonicalWorkspaceJson(JSON.parse(toProjectJson(state, context)))).digest('hex');
  if (data.projectHash !== currentHash) throw new Error('EXPLICIT_HOLES：声明绑定的项目内容已变化，拒绝沿用旧铰杯');
  const partial = buildHoleManifest(state, library, context, { revision, allowPartial: true });
  const unresolved = partial.cabinets.flatMap(c => c.unsupported);
  if (!unresolved.length || unresolved.some(u => !('requirementId' in u) || u.kind !== 'hinge_cup' ||
      !u.explicitFaceHoles || u.explicitFaceHoles.length !== u.quantity))
    throw new Error('EXPLICIT_HOLES：存在非显式铰杯的未配置项，或本项目没有待配铰杯，拒绝导入');
  const requirements = new Set(unresolved.map(u => 'requirementId' in u ? u.requirementId : ''));
  if (data.operations.some(op => !requirements.has(op.requirementId)))
    throw new Error('EXPLICIT_HOLES：显式孔未绑定当前柜体待配需求');
  const existing = new Set(partial.cabinets.flatMap(c => c.holes.map(h => h.holeId)));
  if (data.operations.some(op => existing.has(op.id))) throw new Error('EXPLICIT_HOLES：显式孔ID与已有孔重复');
  const modules = resolveProjectModules(state, library), boards = new Map<string, BoardGeometry>();
  for (const id of state.order) {
    const cab = state.cabinets[id]!, mod = modules.get(cab.moduleId);
    if (!mod) throw new Error(`EXPLICIT_HOLES：柜体${id}依赖缺失`);
    for (const [key, board] of buildBoardMaterials(mod, id, evalCtxOf(state), { params: cab.params, instance: cab.instance })) {
      if (boards.has(key)) throw new Error(`EXPLICIT_HOLES：物理板ID重复 ${key}`);
      boards.set(key, board);
    }
  }
  return appendPilotFaceHoles(partial, boards, data.operations);
}
