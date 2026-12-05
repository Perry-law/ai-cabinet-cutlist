import type { Command } from '../../core/commands';
import type { ViewResult } from './api';
import { DEFAULT_LABEL_PAPER_ID, LABEL_PAPERS, paperSizeText, resolvePaper } from '../../adapter/label-paper';
import { getLabelSettings, setLabelSettings } from './label-settings';

export interface SettingsDialogOptions {
  view: ViewResult;
  onCommand: (command: Command, error: HTMLElement) => Promise<void>;
  onFocusBoard?: () => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
};

function numberField(key: string, title: string, value: number, unit: string, hint: string,
  min: number, step: string, advanced = false): HTMLElement {
  const row = el('label', `settings-field${advanced ? ' advanced' : ''}`, '');
  const copy = el('span', 'settings-field-copy', '');
  copy.append(el('strong', '', title), el('small', '', hint));
  const control = el('span', 'settings-control', '');
  const input = el('input', '', '') as HTMLInputElement;
  input.type = 'number'; input.dataset.setting = key; input.min = String(min); input.step = step; input.value = String(value);
  input.setAttribute('aria-label', title);
  control.append(input, el('span', 'settings-unit', unit));
  row.append(copy, control);
  return row;
}

function section(title: string, description: string): HTMLElement {
  const block = el('section', 'settings-section', '');
  block.append(el('h3', '', title), el('p', 'settings-description', description));
  return block;
}

export function buildSettingsDialog(options: SettingsDialogOptions): HTMLDialogElement {
  const { view } = options;
  const dialog = el('dialog', 'operator-dialog') as HTMLDialogElement;
  dialog.setAttribute('aria-labelledby', 'settings-title');
  const shell = el('div', 'dialog-shell', '');
  const header = el('header', 'dialog-header', '');
  const title = el('div', 'dialog-heading', '');
  title.append(el('h2', '', '项目设置'), el('p', '', `本项目 · 修改会进入历史记录 · r${view.revision}`));
  const close = el('button', 'icon-button', '×') as HTMLButtonElement;
  close.type = 'button'; close.setAttribute('aria-label', '关闭设置');
  close.addEventListener('click', () => dialog.close());
  header.append(title, close); shell.append(header);

  const layout = el('div', 'settings-layout', '');
  const nav = el('nav', 'settings-nav', ''); nav.setAttribute('aria-label', '设置分类');
  const body = el('div', 'settings-body', '');
  const error = el('div', 'settings-error', ''); error.setAttribute('role', 'alert');
  const categories: { id: string; name: string; panel: HTMLElement }[] = [];
  const activate = (id: string) => {
    for (const category of categories) {
      const active = category.id === id;
      category.panel.hidden = !active;
      const b = nav.querySelector<HTMLButtonElement>(`[data-settings-category="${category.id}"]`);
      b?.classList.toggle('active', active);
      b?.setAttribute('aria-current', active ? 'page' : 'false');
    }
    error.textContent = '';
  };
  const addCategory = (id: string, name: string, panel: HTMLElement) => {
    const b = el('button', 'settings-category', name) as HTMLButtonElement;
    b.type = 'button'; b.dataset.settingsCategory = id;
    b.addEventListener('click', () => activate(id));
    nav.append(b); body.append(panel); categories.push({ id, name, panel });
  };

  const nest = section('排样参数', '只影响当前项目。改动会让已有排样结果过期，需要重新排样后再导出。');
  const fields = [
    numberField('partGap', '板件间距', view.nestSettings.partGap, 'mm', '相邻开料件之间的间距', Number.EPSILON, '0.1'),
    numberField('cutterDiameter', '刀具直径', view.nestSettings.cutterDiameter, 'mm', '与板件间距分开设置', Number.EPSILON, '0.1'),
    numberField('stockTrim', '大板留边', view.nestSettings.stockTrim, 'mm', '距大板边缘的安全留空', 0, '0.1'),
    numberField('sheetL', '大板长度', view.nestSettings.sheetL, 'mm', '排样使用的板材长边', Number.EPSILON, '1'),
    numberField('sheetW', '大板宽度', view.nestSettings.sheetW, 'mm', '排样使用的板材短边', Number.EPSILON, '1'),
    numberField('seed', '排样种子', view.nestSettings.seed, '整数', '相同输入与种子可复现同一排样', 0, '1', true),
  ];
  fields.filter(field => !field.classList.contains('advanced')).forEach(field => nest.append(field));
  const advanced = el('details', 'settings-advanced', '');
  const advancedTitle = el('summary', '', '高级参数'); advanced.append(advancedTitle);
  fields.filter(field => field.classList.contains('advanced')).forEach(field => { field.classList.remove('advanced'); advanced.append(field); });
  nest.append(advanced);
  const trim = el('div', 'settings-readonly', `板边留空参数已保存为 F ${view.nestSettings.edgeTrim.F} / B ${view.nestSettings.edgeTrim.B} / L ${view.nestSettings.edgeTrim.L} / R ${view.nestSettings.edgeTrim.R} mm，但当前排样计算尚未使用。`);
  nest.append(trim);
  const nestApply = el('button', 'btn primary', '应用排样参数') as HTMLButtonElement;
  nestApply.type = 'button';
  nestApply.addEventListener('click', () => {
    const values: Record<string, number> = {};
    for (const key of ['partGap', 'cutterDiameter', 'stockTrim', 'sheetL', 'sheetW', 'seed']) {
      const input = nest.querySelector<HTMLInputElement>(`[data-setting="${key}"]`)!;
      const raw = input.value.trim(); const n = Number(raw);
      if (raw === '' || !Number.isFinite(n) || n < Number(input.min) || (key === 'seed' && !Number.isInteger(n))) {
        error.textContent = `${input.getAttribute('aria-label')}需填写有效数值${key === 'seed' ? '整数' : ''}`;
        input.focus(); return;
      }
      values[key] = n;
    }
    const changed = Object.entries(values).some(([key, value]) => view.nestSettings[key as keyof typeof view.nestSettings] !== value);
    if (!changed) { dialog.close(); return; }
    void options.onCommand({ action: 'set_nest_settings', ...values } as Command, error);
  });
  nest.append(nestApply);
  addCategory('nest', '排样', nest);

  const holes = section('孔位规则', '规则只记录本地启用状态。规则内容变化时必须显式接受；缺少规则的加工需求仍保持未配置。');
  const enabled = view.rulesLib?.enabled ?? [];
  holes.append(el('div', 'settings-value', enabled.length ? `已启用：${enabled.join('、')}` : '当前没有启用孔位规则'));
  holes.append(el('div', 'settings-meta', `规则指纹：${view.rulesLib?.fingerprint ?? '无'}`));
  const mismatch = view.cabinets.some(cab => cab.evalError?.code === 'RULES_LIB_MISMATCH');
  if (!enabled.length) {
    const enable = el('button', 'btn primary', '启用三合一规则') as HTMLButtonElement;
    enable.type = 'button'; enable.addEventListener('click', () => void options.onCommand({ action: 'set_rules_lib', op: 'enable', ids: ['cam_d12'] }, error));
    holes.append(enable);
  } else {
    const disable = el('button', 'btn', '禁用当前规则') as HTMLButtonElement;
    disable.type = 'button'; disable.addEventListener('click', () => void options.onCommand({ action: 'set_rules_lib', op: 'disable', ids: enabled }, error));
    holes.append(disable);
    if (mismatch) {
      const accept = el('button', 'btn primary', '接受当前规则内容') as HTMLButtonElement;
      accept.type = 'button'; accept.addEventListener('click', () => void options.onCommand({ action: 'set_rules_lib', op: 'accept', ids: enabled }, error));
      holes.append(accept);
    }
  }
  const holeStates = view.cabinets.filter(c => c.holeInfo).map(c => `${c.id}：${({ ok: '已配置', partial: '部分配置', invalid: '无效', disabled: '规则未启用' } as const)[c.holeInfo!.state]}`);
  if (holeStates.length) holes.append(el('div', 'settings-readonly', holeStates.join(' · ')));
  addCategory('holes', '孔位规则', holes);

  const face = section('加工面', 'A/B 是板件加工协议面，不代表柜外侧。见光面与加工面是独立字段，不会互相推导。');
  const faceLabel = el('label', 'settings-field', '');
  const faceCopy = el('span', 'settings-field-copy', ''); faceCopy.append(el('strong', '', '整单默认加工面'), el('small', '', '单板显式覆盖优先于这里的默认值'));
  const faceSelect = el('select', '', '') as HTMLSelectElement; faceSelect.dataset.setting = 'defaultMachiningFace';
  const faceChoices: [string, string][] = [['', '未指定'], ['A', 'A 面'], ['B', 'B 面']];
  for (const [value, label] of faceChoices) {
    const option = el('option', '', label) as HTMLOptionElement; option.value = value;
    option.selected = (view.defaultMachiningFace ?? '') === value; faceSelect.append(option);
  }
  faceLabel.append(faceCopy, faceSelect); face.append(faceLabel);
  const faceApply = el('button', 'btn primary', '应用默认加工面') as HTMLButtonElement;
  faceApply.type = 'button'; faceApply.addEventListener('click', () => {
    const value = faceSelect.value;
    const next = value === '' ? null : value;
    if ((view.defaultMachiningFace ?? null) === next) { dialog.close(); return; }
    void options.onCommand({ action: 'set_machining_default', face: next as 'A' | 'B' | null }, error);
  });
  face.append(faceApply); addCategory('face', '加工面', face);

  // 标签：客户端打印设置（spec §4）——只进 localStorage，不发项目命令、不进指纹/revision。
  const label = section('标签', '客户端打印设置：只保存在本机浏览器，不进入项目文件，不影响项目修订与指纹。');
  label.append(el('p', '', '桌面打印请核对所选纸型、单面、缩放 100%。系统驱动可能沿用旧预置。'));
  const stored = getLabelSettings();
  const storedPaperKnown = LABEL_PAPERS.some(p => p.id === stored.paperId);
  const paperField = el('label', 'settings-field', '');
  const paperCopy = el('span', 'settings-field-copy', '');
  paperCopy.append(el('strong', '', '标签纸型'), el('small', '', `默认 ${paperSizeText(resolvePaper())}`));
  const paperSelect = el('select', '', '') as HTMLSelectElement; paperSelect.dataset.setting = 'labelPaper';
  for (const p of LABEL_PAPERS) {
    const option = el('option', '', `${p.id}（${p.wMm}×${p.hMm}mm）`) as HTMLOptionElement;
    option.value = p.id; paperSelect.append(option);
  }
  paperSelect.value = storedPaperKnown ? stored.paperId : DEFAULT_LABEL_PAPER_ID;
  paperField.append(paperCopy, paperSelect); label.append(paperField);
  const lanField = el('label', 'settings-field', '');
  const lanCopy = el('span', 'settings-field-copy', '');
  lanCopy.append(el('strong', '', '局域网地址'), el('small', '', '手机扫码需填本机局域网地址，如 http://192.168.x.x:7391；本项预留，二维码待订单归档功能接通后启用'));
  const lanControl = el('span', 'settings-control', '');
  const lanInput = el('input', '', '') as HTMLInputElement;
  lanInput.type = 'text'; lanInput.dataset.setting = 'labelLanAddress'; lanInput.value = stored.lanAddress;
  lanInput.setAttribute('aria-label', '局域网地址');
  lanControl.append(lanInput); lanField.append(lanCopy, lanControl); label.append(lanField);
  const labelHint = el('div', 'settings-label-hint settings-note', '');
  if (!storedPaperKnown)
    labelHint.textContent = `已保存的纸型「${stored.paperId}」不受支持，已回退为 ${paperSizeText(resolvePaper())}`;
  label.append(labelHint);
  const labelApply = el('button', 'btn primary', '应用标签设置') as HTMLButtonElement;
  labelApply.type = 'button';
  labelApply.addEventListener('click', () => {
    setLabelSettings({ paperId: paperSelect.value, lanAddress: lanInput.value.trim() });
    dialog.close();
  });
  label.append(labelApply); addCategory('label', '标签', label);

  const summary = section('项目摘要', '只显示当前已接通的项目级数据。不能编辑的字段不会伪装成可用设置。');
  summary.append(el('div', 'settings-value', `全局板厚 BH：${view.globals.BH ?? '未设置'} mm`));
  summary.append(el('div', 'settings-value', `全局封边厚度：${view.edgebandThick} mm · 随柜体设置：${view.edgebandFollow ? '是' : '否'}`));
  summary.append(el('div', 'settings-value', `柜体数量：${view.cabinets.length} · 项目修订：r${view.revision}`));
  const board = el('button', 'btn', '定位到板件设置') as HTMLButtonElement;
  board.type = 'button'; board.disabled = !options.onFocusBoard;
  board.addEventListener('click', () => { dialog.close(); options.onFocusBoard?.(); });
  summary.append(board); addCategory('summary', '项目摘要', summary);

  body.append(error);
  layout.append(nav, body); shell.append(layout); dialog.append(shell);
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    // Native <dialog> handles Escape; this keeps jsdom behavior consistent in tests.
    dialog.close();
  });
  activate('nest');
  return dialog;
}
