import type { CabinetView } from './api';
import type { Command } from '../../core/commands';
import { PANEL_LABEL_NOTE_MAX } from '../../core/store';

type PanelView = CabinetView['panels'][number];
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
};

function faceSelect(label: string, value: 'A' | 'B' | 'both' | undefined, inherited: string): HTMLSelectElement {
  const select = el('select', 'board-select', '') as HTMLSelectElement;
  const unset = el('option', '', inherited) as HTMLOptionElement; unset.value = ''; select.append(unset);
  const choices: [string, string][] = [['A', 'A 面'], ['B', 'B 面']];
  if (label === '见光面') choices.push(['both', '双面见光']);
  for (const [v, title] of choices) {
    const option = el('option', '', title) as HTMLOptionElement; option.value = v; select.append(option);
  }
  select.value = value ?? '';
  select.setAttribute('aria-label', label);
  return select;
}

export function buildBoardSettings(panel: PanelView | null, onCommand: (command: Command) => Promise<void>): HTMLElement {
  const box = el('section', 'board-settings', '');
  box.dataset.boardSettings = '1';
  box.append(el('h3', 'settings-card-title', '当前板件设置'));
  if (!panel) {
    box.append(el('p', 'settings-description', '在上方板件清单中点选一行，查看尺寸，编辑标签备注、封边和加工面。'));
    return box;
  }
  box.append(el('div', 'board-name', panel.name));
  box.append(el('div', 'board-key', panel.panelKey));
  box.append(el('div', 'board-meta', `${panel.length} × ${panel.width} × ${panel.thickness} mm · ${panel.material} · 纹向 ${panel.grain}`));

  const labelSection = el('div', 'board-setting-group');
  labelSection.append(el('h4', '', '标签工艺标注'));
  const noteRow = el('label', 'board-face-row', '标签备注');
  const note = el('input', 'board-select');
  note.maxLength = PANEL_LABEL_NOTE_MAX;
  note.value = panel.labelMark?.note ?? '';
  note.placeholder = '如：上边斜切';
  noteRow.append(note);
  const shapeRow = el('label', 'board-face-row',
    panel.irregularBoardIds?.length ? '另行标记异形（已识别轮廓）' : '标记异形');
  const shape = el('input', '');
  shape.type = 'checkbox';
  shape.checked = panel.labelMark?.irregular ?? false;
  shapeRow.append(shape);
  const saveLabel = el('button', 'btn', '应用标签标注');
  saveLabel.type = 'button';
  saveLabel.addEventListener('click', () => {
    const text = note.value.trim();
    void onCommand({ action: 'set_panel_label', panelId: panel.panelKey,
      mark: text || shape.checked ? { note: text, irregular: shape.checked } : null });
  });
  const labelActions = el('div', 'board-actions'); labelActions.append(saveLabel);
  labelSection.append(noteRow, shapeRow, labelActions); box.append(labelSection);

  if (panel.qty > 1) {
    box.append(el('div', 'settings-readonly', `该板件为同规格 ${panel.qty} 件一组。逐板命令会作用于整组，当前界面不开放单件覆盖。`));
    return box;
  }

  const edges = panel.settings.edgeband;
  const edgeSection = el('div', 'board-setting-group', '');
  edgeSection.append(el('h4', '', '四边封边（mm）'));
  edgeSection.append(el('div', 'settings-meta', edges.source === 'override' ? '当前值来自逐板覆盖' : '当前值来自柜型模板'));
  const grid = el('div', 'edge-grid', '');
  const inputs: Record<'F' | 'B' | 'L' | 'R', HTMLInputElement> = {} as never;
  for (const side of ['F', 'B', 'L', 'R'] as const) {
    const label = el('label', 'edge-field', `${side} 边`);
    const input = el('input', '', '') as HTMLInputElement; input.type = 'number'; input.min = '0'; input.step = '0.1';
    input.value = String(edges.effective[side]); input.dataset.edge = side;
    input.setAttribute('aria-label', `${side} 边封边厚度`); inputs[side] = input; label.append(input); grid.append(label);
  }
  edgeSection.append(grid, el('div', 'settings-meta', 'F/B/L/R 为板件边号；厚度会影响开料尺寸。'));
  const edgeError = el('div', 'settings-error', ''); edgeError.setAttribute('role', 'alert'); edgeSection.append(edgeError);
  const edgeActions = el('div', 'board-actions', '');
  const apply = el('button', 'btn primary', '应用封边') as HTMLButtonElement; apply.type = 'button';
  apply.addEventListener('click', () => {
    const next: Record<'F' | 'B' | 'L' | 'R', number> = {} as never;
    for (const side of ['F', 'B', 'L', 'R'] as const) {
      const raw = inputs[side].value.trim(); const value = Number(raw);
      if (!raw || !Number.isFinite(value) || value < 0) {
        edgeError.textContent = `${side} 边需填写大于等于 0 的有效数值`;
        inputs[side].focus(); return;
      }
      next[side] = value;
    }
    edgeError.textContent = '';
    void onCommand({ action: 'set_panel_edgeband', panelId: panel.panelKey, edges: next });
  });
  const reset = el('button', 'btn', '恢复模板') as HTMLButtonElement; reset.type = 'button';
  reset.disabled = edges.source === 'template';
  reset.addEventListener('click', () => void onCommand({ action: 'set_panel_edgeband', panelId: panel.panelKey, edges: null }));
  edgeActions.append(apply, reset); edgeSection.append(edgeActions); box.append(edgeSection);

  const faceSection = el('div', 'board-setting-group', ''); faceSection.append(el('h4', '', '加工面与见光面'));
  faceSection.append(el('div', 'settings-meta', '两项独立记录，不互相推导；A/B 是协议面，不代表柜外侧。'));
  const machiningInherited = panel.settings.machiningFace.source === 'project'
    ? `继承项目默认（${panel.settings.machiningFace.value}）` : '未指定';
  const machiningValue = panel.settings.machiningFace.source === 'panel' ? panel.settings.machiningFace.value : undefined;
  const machining = faceSelect('加工面覆盖', machiningValue, machiningInherited);
  const visible = faceSelect('见光面', panel.settings.visibleFace.source === 'panel' ? panel.settings.visibleFace.value : undefined, '未指定');
  const machiningRow = el('label', 'board-face-row', ''); machiningRow.append(el('span', '', `加工面 · ${machiningInherited}`), machining); faceSection.append(machiningRow);
  const visibleRow = el('label', 'board-face-row', ''); visibleRow.append(el('span', '', '见光面'), visible); faceSection.append(visibleRow);
  const applyMachining = el('button', 'btn', '应用加工面') as HTMLButtonElement; applyMachining.type = 'button';
  applyMachining.addEventListener('click', () => void onCommand({ action: 'set_panel_face', panelId: panel.panelKey,
    machiningFace: (machining.value || null) as 'A' | 'B' | null }));
  const applyVisible = el('button', 'btn', '应用见光面') as HTMLButtonElement; applyVisible.type = 'button';
  applyVisible.addEventListener('click', () => void onCommand({ action: 'set_panel_face', panelId: panel.panelKey,
    visibleFace: (visible.value || null) as 'A' | 'B' | 'both' | null }));
  const faceActions = el('div', 'board-actions', ''); faceActions.append(applyMachining, applyVisible); faceSection.append(faceActions);
  box.append(faceSection);
  return box;
}
