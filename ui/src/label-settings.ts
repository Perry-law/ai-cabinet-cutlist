// 标签客户端设置（spec §4）：只进 localStorage，不触碰项目状态 → revision/指纹天然不变。
// 旧键只有 60×40 一种可选值。换用新键，让现有用户也切到车间当前的默认纸型。
import { DEFAULT_LABEL_PAPER_ID } from '../../adapter/label-paper';

const PAPER_KEY = 'dsh.label.paper.v2';
const LAN_KEY = 'dsh.label.lanAddress';

export interface LabelSettings { paperId: string; lanAddress: string }

export function getLabelSettings(): LabelSettings {
  return {
    paperId: localStorage.getItem(PAPER_KEY) ?? DEFAULT_LABEL_PAPER_ID,
    lanAddress: localStorage.getItem(LAN_KEY) ?? '',
  };
}

export function setLabelSettings(patch: Partial<LabelSettings>): void {
  const next = { ...getLabelSettings(), ...patch };
  localStorage.setItem(PAPER_KEY, next.paperId);
  localStorage.setItem(LAN_KEY, next.lanAddress);
}
