// 右栏板件清单表（spec §4/§5）：只渲染视图给的 panels/entities，不另算料单。
// M2.5 T8：逐实体行（data-entity-id 作 3D 点选联动锚点）+ 选中态 + 行点击回选 3D。
import type { CabinetView } from './api';
import { bindContextMenu, type ContextMenuRequest } from './context-menu';

export interface PanelContextRequest extends ContextMenuRequest {
  panelKey: string; entityId: string | null; name: string; qty: number;
}

export interface PanelsOptions {
  selectedEntityId?: string | null;               // 3D 点选反向高亮对应行
  onSelectEntity?: (entityId: string) => void;   // 行点击回选 3D mesh
  selectedPanelKey?: string | null;
  onSelectPanel?: (panelKey: string, entityId: string | null) => void;
  onContextMenu?: (request: PanelContextRequest) => void;
}

const fmt = (n: number): string => String(Math.round(n * 100) / 100);
const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderPanels(cabinet: CabinetView, opts: PanelsOptions = {}): HTMLElement {
  const box = document.createElement('div');
  box.className = 'panel-list';

  const head = document.createElement('h3');
  head.textContent = `板件清单（已定位 ${cabinet.locatedCount}/${cabinet.totalCount}）`;
  box.append(head);

  if (cabinet.evalError) {
    const err = document.createElement('div');
    err.className = 'cabinet-error';
    err.textContent = `求值失败：${cabinet.evalError.message}`;
    box.append(err);
    return box;
  }

  const locatedIds = new Map<string, string[]>();
  for (const e of cabinet.entities) {
    if (!e.located) continue;
    locatedIds.set(e.panelId, [...(locatedIds.get(e.panelId) ?? []), e.entityId]);
  }

  const table = document.createElement('table');
  table.className = 'tnum';   // spec §6：数字列 tabular-nums，尺寸/料单列不跳
  table.innerHTML = `<thead><tr>
    <th>名称</th><th>数量</th><th>尺寸(mm)</th><th>材质</th><th>纹向</th><th>封边 F/B/L/R</th><th>状态</th>
  </tr></thead>`;
  const tbody = document.createElement('tbody');
  const makeKeyboardSelectable = (row: HTMLTableRowElement, activate: () => void): void => {
    row.tabIndex = 0;
    row.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      activate();
    });
  };
  const addRowMenu = (row: HTMLTableRowElement, panelKey: string, entityId: string | null,
    name: string, qty: number, select: () => void): void => {
    if (!opts.onContextMenu) return;
    const open = (request: ContextMenuRequest) => {
      select();
      opts.onContextMenu?.({ ...request, panelKey, entityId, name, qty });
    };
    bindContextMenu(row, open);
    const cell = row.cells[0]!;
    cell.classList.add('board-name-cell');
    const trigger = document.createElement('button');
    trigger.type = 'button'; trigger.className = 'row-context-trigger'; trigger.textContent = '⋯';
    trigger.title = `${name}的快捷操作`; trigger.setAttribute('aria-label', `${name}的快捷操作`);
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.addEventListener('click', event => {
      event.stopPropagation();
      const rect = trigger.getBoundingClientRect();
      open({ x: rect.left, y: rect.bottom, returnFocus: trigger });
    });
    cell.append(trigger);
  };
  for (const p of cabinet.panels) {
    const edgeValues = p.settings?.edgeband.effective ?? p.edges;
    const edges = [edgeValues.F, edgeValues.B, edgeValues.L, edgeValues.R].join('/') +
      (p.settings?.edgeband.source === 'override' ? ' *' : '');
    const size = `${fmt(p.length)}×${fmt(p.width)}×${fmt(p.thickness)}`;
    // R25-2：每个单元格只生成一次完整闭合 td（材质格带省略号 class/title），
    // 已定位/未定位两分支共用同一个 cells 构造函数——禁止再外包 <td> 造成嵌套错位
    const cells = (qtyCell: string): string =>
      `<td>${esc(p.name)}</td><td>${qtyCell}</td><td>${size}</td>` +
      `<td class="mat" title="${esc(p.material)}">${esc(p.material)}</td>` +
      `<td>${p.grain}</td><td>${edges}</td>`;
    // 已定位实体逐一行（data-entity-id 联动锚点）；同名板第 i 件标 i/qty
    const ids = locatedIds.get(p.panelId) ?? [];
    const panelKey = p.panelKey ?? `${cabinet.id}/${p.panelId}`;
    ids.forEach((entityId, i) => {
      const tr = document.createElement('tr');
      tr.dataset.entityId = entityId;
      if (opts.selectedEntityId === entityId) tr.classList.add('selected');
      if (opts.selectedPanelKey === panelKey) tr.classList.add('panel-active');
      tr.dataset.panelKey = panelKey;
      tr.innerHTML = cells(ids.length > 1 ? `${i + 1}/${p.qty}` : String(p.qty)) + '<td>已定位</td>';
      const select = () => {
        if (opts.onSelectPanel) opts.onSelectPanel(panelKey, entityId);
        else opts.onSelectEntity?.(entityId);
      };
      tr.addEventListener('click', select);
      makeKeyboardSelectable(tr, select);
      addRowMenu(tr, panelKey, entityId, p.name, p.qty, select);
      tbody.append(tr);
    });
    // 未定位余量聚一行（无 entityId 锚点）
    const unlocated = p.qty - ids.length;
    if (unlocated > 0) {
      const tr = document.createElement('tr');
      tr.dataset.panelKey = panelKey;
      if (opts.selectedPanelKey === panelKey) tr.classList.add('panel-active');
      tr.innerHTML = cells(String(unlocated)) +
        `<td><span class="unlocated">未定位×${unlocated}</span></td>`;
      const select = () => opts.onSelectPanel?.(panelKey, null);
      tr.addEventListener('click', select);
      makeKeyboardSelectable(tr, select);
      addRowMenu(tr, panelKey, null, p.name, unlocated, select);
      tbody.append(tr);
    }
  }
  table.append(tbody);
  box.append(table);
  box.append(Object.assign(document.createElement('div'), {
    className: 'table-hint', textContent: '右表最适栏宽 ≥1280px 桌面；窄侧栏可横向滚动查看',
  }));
  return box;
}
