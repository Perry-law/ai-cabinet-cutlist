// 共享排样合同：零DOM/零IO；浏览器标签与Node导出消费同一几何语义。
import { cutSize, quantizeMm } from './cutsize';
import type { Panel } from '../core/cabinet';

/** 排样结果的基准与版本：旧 JSON 没有这两项，**不允许**被静默当开料尺寸解释（R1）。 */
export const NEST_FORMAT = 2 as const;
export const NEST_BASIS = 'cut-size' as const;

export interface NestLike {
  nestFormat?: number;
  basis?: string;
  sheet?: { L: number; W: number };
  /** 实际生效的排样参数。stockTrim（留边）/cutterDiameter（刀径）参与 nc/full 的消费校验
   *  （GPT 复核 P3/PF4）；partGap/seed 若提供也必须合法才并入消费快照 */
  params?: { cutterDiameter?: number; stockTrim?: number; partGap?: number; seed?: number };
  groups: { material: string; thickness: number;
    sheets: { index: number; placements: {
      srcId?: string; panelId?: string; x: number; y: number; w: number; h: number;
      rotated?: boolean; grain?: string;
    }[] }[] }[];
}

/**
 * **机器几何量化合同**：尺寸/板厚一律按 1e-3 取整后再比较与输出。
 * 排样 CSV 写的是 3 位小数，料单若保留全精度（`650.3333333333334`），
 * 自己链上就会把自己的正常件判成「尺寸不符」（GPT 复验 N2）。
 * CSV、expected、比较三处必须共用这一个函数，不允许各写各的容差。
 */
/** 见 `cutsize.quantizeMm`：CSV / expected / 比较共用同一份量化。 */
export const quantize3 = quantizeMm;

/** 料单期望：每个 panelId 的开料尺寸与件数。 */
export interface ExpectedPart {
  panelId: string;
  material: string;
  thickness: number;
  qty: number;
  cutW: number;
  cutH: number;
  /** canonical 纹向。Python 将 length 边沿大板 X、width 边沿大板 X；不是一律禁止 rotated。 */
  grain: string;
}

/**
 * 排样来源校验（R1）。不一致一律抛错，不做「尽量对上」。
 */
export function assertNestMatchesProject(nest: NestLike, expected: readonly ExpectedPart[]): void {
  if (nest.nestFormat !== NEST_FORMAT)
    throw new Error(`排样结果格式版本不符（收到 ${nest.nestFormat ?? '无'}，要求 ${NEST_FORMAT}）：` +
      '旧排样按成品尺寸，不能当开料尺寸直接用，请重新排样');
  if (nest.basis !== NEST_BASIS)
    throw new Error(`排样结果基准不符（收到 ${nest.basis ?? '无'}，要求 ${NEST_BASIS}）：` +
      '无法证明 placement 已扣封边，拒绝出机台文件');

  // 板幅必须是合法正有限数：缺省或坏值都必须拒，不能靠「没板幅就不查」放行（GPT 复验 N3）
  const board = nest.sheet;
  if (!board || !Number.isFinite(board.L) || !Number.isFinite(board.W) || board.L <= 0 || board.W <= 0)
    throw new Error('排样结果缺合法板幅（sheet.L / sheet.W 必须为正有限数）：无法核对件是否出板，拒绝出机台文件');
  // 刀径必须显式给出且为正 —— 不能悄悄用默认 6mm 顶替未知值
  const tool = nest.params?.cutterDiameter;
  if (tool === undefined || !Number.isFinite(tool) || tool <= 0)
    throw new Error(`排样结果缺合法刀径（params.cutterDiameter 必须为正有限数，收到 ${tool ?? '无'}）：拒绝出机台文件`);

  const want = new Map(expected.map(e => [e.panelId, e]));
  const seen = new Map<string, number>();
  const problems: string[] = [];
  for (const g of nest.groups) {
    for (const s of g.sheets) {
      for (const p of s.placements) {
        const id = p.panelId;
        if (!id) { problems.push('排样里有件缺 panelId，无法核对'); continue; }
        const e = want.get(id);
        if (!e) { problems.push(`排样含料单外的件 ${id}`); continue; }
        if (e.material !== g.material || e.thickness !== quantize3(g.thickness))
          problems.push(`${id} 的材质/厚度与料单不符（${g.material}/${g.thickness} vs ${e.material}/${e.thickness}）`);
        problems.push(...placementGeometryProblems(p, e, id));
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
    }
  }
  for (const e of expected) {
    const got = seen.get(e.panelId) ?? 0;
    if (got !== e.qty) problems.push(`${e.panelId} 件数不符（排样 ${got}，料单 ${e.qty}）`);
  }
  if (problems.length) {
    const head = problems.slice(0, 5).join('；');
    throw new Error(`排样与项目料单不一致：${problems.length} 处 —— ${head}${problems.length > 5 ? ' …' : ''}`);
  }
}

/**
 * 由项目料单算出排样期望（R1 用）。尺寸一律是**开料尺寸**，与排样 CSV 同源。
 */
export function expectedFromCutlist(panels: readonly Panel[], bandThick: number): ExpectedPart[] {
  return panels.map(p => {
    const cs = cutSize(p.length, p.width, p.edgeband);
    return { panelId: p.panelId, material: p.material, thickness: quantize3(p.thickness), qty: p.qty,
      cutW: quantize3(cs.W), cutH: quantize3(cs.L), grain: p.grain };
  });
}

/** 浏览器与NC共用：只核单件开料外包/旋转/canonical纹向，不做IO或刀路生成。 */
export function placementGeometryProblems(
  p: { w: number; h: number; rotated?: boolean; grain?: string },
  e: Pick<ExpectedPart, 'cutW' | 'cutH' | 'grain'>, id: string,
): string[] {
  const problems: string[] = [];
  if (![p.w, p.h].every(v => Number.isFinite(v) && v > 0))
    return [`${id} 的开料尺寸必须为正有限数（${p.w}×${p.h}）`];
  // 纹向：排样必须带来纹向，且与料单一致；对不上说明不是当前项目的排样
  if (p.grain === undefined) problems.push(`${id} 的排样缺纹向，无法核对`);
  else if (p.grain !== e.grain) problems.push(`${id} 的纹向与料单不符（${p.grain} vs ${e.grain}）`);
  // 与 nest_sheets.orientations 同合同：CSV 的 length=cutH、width=cutW。
  // rotated=false 是 (L,W)，true 是 (W,L)。旧实现把 locked width 的合法
  // true 全拒，同时只查两维可交换会放过伪造 false 的横纹件。
  const alongLength = quantize3(p.w) === e.cutH && quantize3(p.h) === e.cutW;
  const alongWidth = quantize3(p.w) === e.cutW && quantize3(p.h) === e.cutH;
  if (!alongLength && !alongWidth)
    problems.push(`${id} 的开料尺寸与料单不符（${p.w}×${p.h} vs ${e.cutW}×${e.cutH}）`);
  if (typeof p.rotated !== 'boolean') problems.push(`${id} 的排样缺合法旋转标记 rotated`);
  else if (p.rotated ? !alongWidth : !alongLength)
    problems.push(`${id} 的旋转标记与实际开料方向不符`);
  if (e.grain === 'length' || e.grain === 'width') {
    const wantRotated = e.grain === 'width';
    const rightGeometry = wantRotated ? alongWidth : alongLength;
    if (!rightGeometry) problems.push(`${id} 的纹向方向不符（grain=${e.grain}，要求 ${wantRotated ? '板宽' : '板长'}沿大板 X）`);
    // 方板无法从尺寸辨别旋转，仍需保留并核对轴声明。
    if (typeof p.rotated === 'boolean' && p.rotated !== wantRotated)
      problems.push(`${id} 是锁纹件（grain=${e.grain}），旋转标记必须为 ${wantRotated}`);
  } else if (e.grain !== 'free') problems.push(`${id} 的未知纹向 ${e.grain}，无法核对方向`);
  return problems;
}
