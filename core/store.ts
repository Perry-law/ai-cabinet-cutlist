import { z } from 'zod';
import type { StructureStack } from './structure-schema';
import type { RulesLibState } from './rules';
import type { EvalContext } from './cabinet';
import type { MachiningFace, PanelFaceMarks } from './machining-face';

export interface CabinetPose { x: number; y: number; z: number; rotY: 0 | 90 | 180 | 270 }
export const ZERO_POSE: CabinetPose = { x: 0, y: 0, z: 0, rotY: 0 };
export interface CabinetInstance {
  id: string; moduleId: string; moduleVersion: number;
  moduleHash: string; // 建柜时的模块内容指纹（core/module.ts moduleHash）
  structure?: StructureStack; // 本柜动态部件及固定基线，项目v6
  params: Record<string, number>;
  instance: CabinetPose; // 装配位姿（世界坐标 mm + 绕 Y 旋转）；format v4 起入档，v2/v3 迁移补零
}
export interface NestSettings {
  partGap: number; // 件间距 mm，旧 kerf 的语义映射
  cutterDiameter: number; // 刀具直径 mm，与件间距分开
  stockTrim: number; // 大板边缘留空 mm（非负）
  edgeTrim: { F: number; B: number; L: number; R: number }; // 暂只持久化，不启用毛料扣减
  sheetL: number; // 板材长 mm
  sheetW: number; // 板材宽 mm
  seed: number;   // 排样随机种子
}
export const DEFAULT_NEST: NestSettings = { partGap: 7, cutterDiameter: 6, stockTrim: 3, sheetL: 2440, sheetW: 1220, seed: 42, edgeTrim: { F: 0, B: 0, L: 0, R: 0 } };
export interface ProjectState {
  globals: Record<string, number>;
  edgebandThick: number;
  edgebandFollow: 0 | 1;
  cabinets: Record<string, CabinetInstance>;
  order: string[];
  nestSettings: NestSettings;
  rulesLib: RulesLibState | null;
  /**
   * 整单默认加工面。`undefined` = 未定 —— 若有单面饰面板，导出机床文件会被拦。
   * 用户 2026-10-17 口径：整单一个默认 + 例外单改。见 core/machining-face.ts。
   */
  defaultMachiningFace?: MachiningFace;
  /** 逐板覆盖（键 = Panel.panelId）。只放用户显式标过的板，不预填。 */
  panelFaces?: PanelFaceMarks;
  /**
   * 逐板封边覆盖（键 = Panel.panelId，值 = 四边封边带厚 mm）。
   *
   * 为什么必须有这一层：封边不是柜型的固有属性，是**拆单时逐块板标**的
   * （用户 2026-10-18：'有些条子是不需要封边的，拆单的时候标注这块板不用封四边'）。
   * 柜型里的四边值只是默认，拆单员要能单独改某一块。
   *
   * 注意：改这里会改**开料尺寸**（成品 − 封边扣减），一路影响清单/排样/NC，不只是显示。
   */
  panelEdgebands?: PanelEdgebandMarks;
  /** 标签工艺提示，以源板件 ID 为键，同规格实例共享。 */
  panelLabelMarks?: Record<string, PanelLabelMark>;
}

export const PANEL_LABEL_NOTE_MAX = 48;
export const PanelLabelMarkSchema = z.object({
  note: z.string().trim().max(PANEL_LABEL_NOTE_MAX).refine(note => !/[\x00-\x1f\x7f]/.test(note)),
  irregular: z.boolean(),
}).strict();
export type PanelLabelMark = z.infer<typeof PanelLabelMarkSchema>;

/** 一条逐板封边覆盖：四边各自的封边带厚（mm）。 */
export type PanelEdgeband = { F: number; B: number; L: number; R: number };
export type PanelEdgebandMarks = Record<string, PanelEdgeband>;

/** 某块板**实际生效**的四边封边：逐板覆盖优先，否则用柜型算出来的默认值。 */
export function panelEdgebandOf(
  panel: { panelId: string; edgeband: PanelEdgeband }, state: ProjectState,
): PanelEdgeband {
  return state.panelEdgebands?.[panel.panelId] ?? panel.edgeband;
}
export function emptyProject(): ProjectState {
  return { globals: { BH: 18 }, edgebandThick: 1.0, edgebandFollow: 1, cabinets: {}, order: [], nestSettings: structuredClone(DEFAULT_NEST), rulesLib: null };
}
export function evalCtxOf(s: ProjectState): EvalContext {
  return { globals: s.globals, edgebandThick: s.edgebandThick, edgebandFollow: s.edgebandFollow };
}
