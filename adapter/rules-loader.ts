// 文件系统只在边界加载。core 命令/History/规则选择始终接受显式 context。
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HardwareProfileSchema, HoleRuleSchema, type HoleRule, type RulesContext } from '../core/rules';
import type { HardwareProfile } from '../core/holes';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function loadDir<T>(dir: string, parse: (raw: unknown) => T, idOf: (item: T) => string): ReadonlyMap<string, T> {
  const map = new Map<string, T>();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('_')).sort()) {
    const item = parse(JSON.parse(readFileSync(join(dir, file), 'utf8'))), id = idOf(item);
    if (map.has(id)) throw new Error(`库 id 重复：${id}`); map.set(id, item);
  }
  return map;
}
export function loadHardwareDir(dir: string): ReadonlyMap<string, HardwareProfile> {
  return loadDir(dir, raw => HardwareProfileSchema.parse(raw), item => item.hardwareId);
}
export function loadRulesDir(dir: string): ReadonlyMap<string, HoleRule> {
  return loadDir(dir, raw => HoleRuleSchema.parse(raw), item => item.ruleId);
}
export function loadRulesContext(hardwareDir = join(ROOT, 'hardware'), rulesDir = join(ROOT, 'rules')): RulesContext {
  return { hardware: loadHardwareDir(hardwareDir), rules: loadRulesDir(rulesDir) };
}
