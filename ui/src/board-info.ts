import type { CabinetView } from './api';
import './board-info.css';

/** Resolve the actual entity; names, slash splitting and aggregate qty are not identities. */
export function selectedBoardInfo(cabinets: readonly CabinetView[], entityId: string | null) {
  if (!entityId) return null;
  const matches = cabinets.flatMap(cabinet => cabinet.evalError ? [] : cabinet.entities
    .filter(entity => entity.entityId === entityId && entity.located)
    .map(entity => ({ cabinet, entity })));
  if (matches.length !== 1) return null;
  const { cabinet, entity } = matches[0]!;
  const panels = cabinet.panels.filter(panel => panel.panelId === entity.panelId);
  if (panels.length !== 1) return null;
  return { cabinet, entity, panel: panels[0]! };
}

/** Read-only information from the server view; never derives cut size or colour from geometry. */
export function buildBoardInfo(cabinets: readonly CabinetView[], entityId: string | null,
  onClose: () => void): HTMLElement | null {
  const selected = selectedBoardInfo(cabinets, entityId);
  if (!selected) return null;
  const { cabinet, entity, panel } = selected;
  const card = document.createElement('section');
  card.className = 'board-info-card';
  card.dataset.entityId = entity.entityId;
  card.setAttribute('aria-label', '所选板件信息');
  card.setAttribute('aria-live', 'polite');
  const header = document.createElement('header');
  const title = document.createElement('strong'); title.textContent = panel.name;
  const close = document.createElement('button');
  close.type = 'button'; close.className = 'board-info-close'; close.textContent = '×';
  close.setAttribute('aria-label', '关闭板件信息'); close.addEventListener('click', onClose);
  header.append(title, close); card.append(header);
  const fields = document.createElement('dl');
  const value = (number: number) => Number.isFinite(number) && number > 0
    ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 }).format(number) : '未提供';
  const row = (label: string, text: string) => {
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd'); dd.textContent = text;
    fields.append(dt, dd);
  };
  row('柜体', cabinet.id);
  row('成品尺寸', `${value(panel.length)} × ${value(panel.width)} × ${value(panel.thickness)} mm`);
  row('材质/颜色', panel.material.trim() || '未提供');
  row('板件编号', entity.entityId);
  card.append(fields);
  return card;
}
