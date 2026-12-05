import { resolveProjectModules } from '../core/structure';
import type { CabinetModule } from '../core/module';
import { assertModuleCurrent } from '../core/guard';
import { buildBoardMaterials, type BoardGeometry } from '../core/connections';
import { containsArc } from '../core/outline';
import { evalCtxOf, type ProjectState } from '../core/store';

/** Current NC writer cuts rectangles only. A matching bounding box is not a complete contour. */
function unsupported(board: BoardGeometry): string | null {
  if (containsArc(board.outline)) return '圆弧板目前仅支持建模核对，未启用圆弧开料NC';
  const rings = board.outline.rings;
  if (rings.length !== 1 || rings[0]?.kind !== 'outer') return '内环/多环尚无开料NC工序';
  const eps = 1e-7, W = board.W, L = board.L;
  let perimeter = 0;
  for (const {from:a,to:b} of rings[0].segments) {
    const dx = Math.abs(b[0]-a[0]), dy = Math.abs(b[1]-a[1]);
    const horizontal = dy <= eps && (Math.abs(a[1])<=eps || Math.abs(a[1]-L)<=eps);
    const vertical = dx <= eps && (Math.abs(a[0])<=eps || Math.abs(a[0]-W)<=eps);
    if (!(horizontal || vertical) || [a,b].some(([x,y])=>x < -eps || x>W+eps || y < -eps || y>L+eps))
      return '缺口/斜边等非矩形轮廓尚无开料NC工序';
    perimeter += dx+dy;
  }
  return Math.abs(perimeter-2*(W+L))<=eps ? null : '外环不等于完整矩形边界';
}

export function assertRectangularNcGeometry(state: ProjectState, modules: ReadonlyMap<string,CabinetModule>): void {
  modules=resolveProjectModules(state,modules);
  const issues:string[]=[];
  for (const id of state.order) {
    const cabinet=state.cabinets[id]!, mod=modules.get(cabinet.moduleId);
    if(!mod) throw new Error(`未知模块 ${cabinet.moduleId}`);
    assertModuleCurrent(cabinet,mod);
    const boards=buildBoardMaterials(mod,id,evalCtxOf(state),{params:cabinet.params,instance:cabinet.instance});
    for(const board of boards.values()){
      const reason=unsupported(board);
      if(reason) issues.push(`${board.boardId}：${reason}`);
    }
  }
  if(issues.length) throw new Error(`NC_OUTLINE_UNSUPPORTED：${issues.join('；')}。当前矩形NC不能冒充已完成异形加工。`);
}
