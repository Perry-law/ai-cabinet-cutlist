import { moduleHash, type CabinetModule } from './module';
import { emptyProject, ZERO_POSE } from './store';
import { buildView, type CabinetView } from './view';

export type ModulePreview =
  | { status: 'ready'; cabinet: CabinetView }
  | { status: 'unavailable'; message: string };

/** Default template geometry is an independent view, never a command on the active Session. */
export function buildModulePreview(mod: CabinetModule): ModulePreview {
  try {
    const state = emptyProject();
    const id = 'template-preview';
    state.order = [id];
    state.cabinets[id] = { id, moduleId: mod.id, moduleVersion: mod.version, moduleHash: moduleHash(mod),
      params: Object.fromEntries(Object.entries(mod.params).map(([key, def]) => [key, def.default])),
      instance: { ...ZERO_POSE } };
    const cabinet = buildView(state, new Map([[mod.id, mod]]), { canUndo: false, canRedo: false }, 0).cabinets[0]!;
    if (cabinet.evalError) return { status: 'unavailable', message: cabinet.evalError.message };
    if (!cabinet.totalCount || cabinet.locatedCount !== cabinet.totalCount)
      return { status: 'unavailable', message: '模板有未定位板件，暂不生成局部结构图' };
    if (cabinet.outlineSimplified3D)
      return { status: 'unavailable', message: '模板轮廓当前只能简化显示，暂不生成结构缩略图' };
    return { status: 'ready', cabinet };
  } catch (error) {
    return { status: 'unavailable', message: error instanceof Error ? error.message : String(error) };
  }
}
