/** 唯一物理实例展开规则：完整源ID原样保留，qty>1追加#i；不解析或截断任何ID。 */
export const expandedBoardIds = (panels: readonly { panelId: string; qty: number }[]): string[] =>
  panels.flatMap(p => Array.from({ length: p.qty }, (_, i) =>
    p.qty > 1 ? `${p.panelId}#${i + 1}` : p.panelId));
