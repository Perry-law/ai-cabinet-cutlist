import { moduleHash, type CabinetModule } from './module';
import type { CabinetInstance } from './store';

// 模块版本+内容指纹失配（GPT 二轮 B1）：建柜实例盖戳后与库内同名模块比对失败时抛出。
// 修改入口（set_param/duplicate_cabinet）与导出/导入共用，禁止用换库后的新公式静默重算旧单。
export class ModuleMismatchError extends Error {
  constructor(message: string) { super(message); this.name = 'ModuleMismatchError'; }
}

export function assertModuleCurrent(
  inst: Pick<CabinetInstance, 'id' | 'moduleId' | 'moduleVersion' | 'moduleHash'>,
  mod: CabinetModule,
): void {
  if (mod.version !== inst.moduleVersion)
    throw new ModuleMismatchError(
      `柜型 ${inst.moduleId} 版本不符：项目=${inst.moduleVersion}，库=${mod.version}（禁止用新公式静默重算旧单）`);
  if (moduleHash(mod) !== inst.moduleHash)
    throw new ModuleMismatchError(
      `柜型 ${inst.moduleId} 内容已变更但版本号未动（模块公式面与建柜时不同，禁止静默重算旧单；请 bump version 或重建柜体）`);
}
