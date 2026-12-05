import { buildStructureDialog } from './structure-editor';
import { cuttingProjectName } from '../../core/project-file-name';
// 三栏骨架主入口（spec §4）。无框架无路由：状态 = 服务端 History 的投影，
// 一切操作翻译成命令走 /api/command，拿响应视图直接整体重渲染。
import './style.css';
import { buildBoardInfo } from './board-info';
import {
  getModules, getState, getWorkspaceMeta, send, listProjects, saveProject, saveProjectAs, openProjectWithPolicy, importProjectJson,
  type ModuleMeta, type ModuleErrorItem, type ErrResult, type ViewResult, getWorkspaceContextSnapshot, checkWorkspaceHoleReview,
} from './api';
import { buildForm, markError } from './form';
import { moduleThumbnail } from './module-thumbnail';
import { renderPanels, type PanelContextRequest } from './panels';
import { boardSvg } from './holes2d';
import { diagnoseOutline } from './outline-diag';
import { labelSvgElement } from './label-render';
import { getLabelSettings } from './label-settings';
import { sha256Hex } from './sha256';
import { LABEL_PAPERS, paperSizeText, resolvePaper, type LabelPaper } from '../../adapter/label-paper';
import type { LabelBoardInput } from '../../adapter/label-gen';
import { verifyNestForLabels } from '../../adapter/label-verify';
import type { LabelBatchItem, LabelVerifyPanel } from '../../adapter/label-verify';
import { labelPrintHtml } from '../../adapter/label-print';
import { labelFabricationFields } from '../../adapter/label';
import { buildOperatorMenus } from './operator-menu';
import { buildSettingsDialog } from './settings-dialog';
import { buildBoardSettings } from './board-settings';
import { askChoice, askText } from './input-dialog';
import { bindContextMenu, showContextMenu, type ContextMenuRequest } from './context-menu';
import type { Board2DView, HoleView } from '../../core/view';
import type { NestResult } from './api';
import { mountCanvas, type CanvasHandle, type StdView } from './canvas3d';
import { mountNestView, getNestSnapshot, resetNestSnapshot, latestRevision } from './nestview';
import { mountWorkspaceNav } from './workspace-nav';
import { chooseProjectText, printLabelDocument } from './desktop-bridge';

let moduleItems: (ModuleMeta | ModuleErrorItem)[] = [];
let view: ViewResult | null = null;
let viewEpoch = 0; // 文件热改可在同一项目revision产生新视图，异步导出仍须验顺序
let selectedId: string | null = null;
let bannerTimer: ReturnType<typeof setTimeout> | null = null;
let midTab: '3d' | 'nest' | 'holes' = '3d';
let holeFace: 'A' | 'B' = 'A';
let holeShowDims = true;
let holeShowDepth = false;
let holeAllowPartial = false;
let lastHoleExport: { revision: number; rulesLib: string | null } | null = null;
let canvas3dHandle: CanvasHandle | null = null;
// 观察交互状态（spec §5）：单柜聚焦 ↔ 项目整体组合；隐门只过滤 kind=door；纹向箭头默认关
let midScope: 'cabinet' | 'all' = 'cabinet';
let hideDoors = false;
let showGrain = false;
let selectedEntityId: string | null = null;
let selectedPanelKey: string | null = null;
let holeInspection = false;
let selectedHole: HoleView | null = null;
// 窄屏（手机）单列切换：一次只显示一栏，用底部「柜体 / 模型 / 参数」切。
// 显隐是纯 CSS（#app[data-panel]），这里只存"该显示哪栏"；宽屏下这个属性没人读。
let mobilePanel: 'left' | 'mid' | 'right' = 'left';
let actionsOpen = false;
let lastStdView: StdView = 'iso';
let deepLinkNotice: string | null = null;
const VIEW_STATE_PREFIX = 'dsh-workbench-view-v1:';
interface WorkbenchViewState {
  format: 'dsh-workbench-view'; version: 1; workspaceId: string; epoch: number; selectedId: string | null; selectedEntityId: string | null;
  selectedPanelKey: string | null; midTab: '3d' | 'nest' | 'holes'; midScope: 'cabinet' | 'all';
  hideDoors: boolean; showGrain: boolean; holeInspection: boolean; mobilePanel: 'left' | 'mid' | 'right';
  holeFace: 'A' | 'B'; holeShowDims: boolean; holeShowDepth: boolean; stdView: StdView;
}
// 断点必须与 style.css 的 @media (max-width: 1024px) 一致，两处同改。
const NARROW_MQ = '(max-width: 1024px)';
const isNarrow = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia(NARROW_MQ).matches;

function currentWorkspaceContext(): ReturnType<typeof getWorkspaceContextSnapshot> {
  // Legacy single-page mode and isolated UI harnesses may not expose workspace context.
  // View state is an enhancement; its absence must never prevent the cabinet UI from loading.
  try { return getWorkspaceContextSnapshot(); } catch { return null; }
}

const isMeta = (m: ModuleMeta | ModuleErrorItem): m is ModuleMeta => 'params' in m;
const isErr = (r: ViewResult | ErrResult): r is ErrResult => !r.ok;

function saveViewState(): void {
  const context = currentWorkspaceContext();
  if (!context || !view) return;
  const key = VIEW_STATE_PREFIX + context.workspaceId + ':' + context.epoch;
  const state: WorkbenchViewState = {
    format: 'dsh-workbench-view', version: 1, workspaceId: context.workspaceId, epoch: context.epoch,
    selectedId: view.cabinets.some(cabinet => cabinet.id === selectedId) ? selectedId : null,
    selectedEntityId, selectedPanelKey, midTab, midScope, hideDoors, showGrain, holeInspection, mobilePanel,
    holeFace, holeShowDims, holeShowDepth, stdView: lastStdView,
  };
  try {
    sessionStorage.setItem(key, JSON.stringify(state));
    for (const oldKey of Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.key(index))
      .filter((value): value is string => typeof value === 'string' && value.startsWith(VIEW_STATE_PREFIX) && value !== key)) sessionStorage.removeItem(oldKey);
  } catch { /* Private browsing/quota errors must not block editing the cabinet. */ }
}

function restoreViewState(): void {
  const context = currentWorkspaceContext();
  if (!context || !view) return;
  try {
    const raw = sessionStorage.getItem(VIEW_STATE_PREFIX + context.workspaceId + ':' + context.epoch);
    if (!raw) return;
    const saved = JSON.parse(raw) as Partial<WorkbenchViewState>;
    if (saved.format !== 'dsh-workbench-view' || saved.version !== 1 || saved.workspaceId !== context.workspaceId || saved.epoch !== context.epoch) return;
    const cabinet = view.cabinets.find(item => item.id === saved.selectedId);
    selectedId = cabinet?.id ?? null;
    selectedEntityId = cabinet?.entities.some(entity => entity.entityId === saved.selectedEntityId) ? saved.selectedEntityId! : null;
    selectedPanelKey = cabinet?.panels.some(panel => panel.panelKey === saved.selectedPanelKey) ? saved.selectedPanelKey! : null;
    midTab = saved.midTab === 'nest' || saved.midTab === 'holes' ? saved.midTab : '3d';
    midScope = saved.midScope === 'all' ? 'all' : 'cabinet';
    hideDoors = saved.hideDoors === true;
    showGrain = saved.showGrain === true;
    holeInspection = saved.holeInspection === true;
    mobilePanel = saved.mobilePanel === 'mid' || saved.mobilePanel === 'right' ? saved.mobilePanel : 'left';
    holeFace = saved.holeFace === 'B' ? 'B' : 'A';
    holeShowDims = saved.holeShowDims !== false;
    holeShowDepth = saved.holeShowDepth === true;
    lastStdView = saved.stdView === 'front' || saved.stdView === 'top' || saved.stdView === 'left' ? saved.stdView : 'iso';
  } catch { /* Corrupt UI state is disposable; the project and server Session remain authoritative. */ }
}

// ---------- 服务端交互 ----------

async function run(cmd: unknown): Promise<void> {
  try {
    const r = await send(cmd);
    if (isErr(r)) return showError(r);
    rerender(r);
  } catch {
    banner('本机服务掉线', true);
  }
}

// 结构化错误：能定位到当前选中柜体的字段/约束就标红，其余进顶栏（不解析中文消息）
function showError(r: ErrResult): void {
  const err = r.error;
  const form = document.querySelector<HTMLElement>('.param-form');
  if (form && err.cabinetId !== undefined && err.cabinetId === selectedId &&
      (err.field !== undefined || err.constraintIndex !== undefined)) {
    markError(form, err);
  }
  banner(`${err.code}: ${err.message}`, true);
}

function banner(text: string, isError = false): void {
  const el = document.querySelector('#banner');
  if (!el) return;
  el.textContent = text;
  el.className = isError ? 'banner error show' : 'banner show';
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => el.classList.remove('show'), isError ? 8000 : 3000);
}

// ---------- 柜体操作 ----------

// id 自动 = 模块名 + 两位序号，跳过已占用
function nextId(base: string): string {
  const ids = new Set(view?.cabinets.map(c => c.id) ?? []);
  for (let i = 1; i <= 99; i++) {
    const id = `${base}${String(i).padStart(2, '0')}`;
    if (!ids.has(id)) return id;
  }
  throw new Error('柜体序号已用完（99）');
}

async function addCabinet(mod: ModuleMeta): Promise<void> {
  const id = nextId(mod.name);
  await run({ action: 'create_cabinet', id, module: mod.id });
  if (view?.cabinets.some(c => c.id === id)) select(id);
}

async function duplicateCabinet(id: string): Promise<void> {
  const src = view?.cabinets.find(c => c.id === id);
  if (!src) return;
  const cab = view!.cabinets.find(c => c.id === id)!;
  const newId = nextId(cab.moduleId ? (moduleName(cab.moduleId) ?? id) : id);
  const r = await send({ action: 'duplicate_cabinet', id, newId });
  if (isErr(r)) return showError(r);
  rerender(r);
  select(newId);
}

function moduleName(moduleId: string): string | undefined {
  return moduleItems.filter(isMeta).find(m => m.id === moduleId)?.name;
}

async function deleteCabinet(id: string): Promise<void> {
  await run({ action: 'delete_cabinet', id });
  if (selectedId === id) select(null);
}

// 改名 = duplicate + delete 组合（spec §4 项目柜体列表）
async function renameCabinet(id: string): Promise<void> {
  const name = await askText('重命名柜体', id, '新柜体名（将以新 ID 重建，旧柜体随后删除）');
  if (!name || name === id) return;
  const r1 = await send({ action: 'duplicate_cabinet', id, newId: name });
  if (isErr(r1)) return showError(r1);
  await run({ action: 'delete_cabinet', id });
  if (view?.cabinets.some(c => c.id === name)) select(name);
}

function cabinetMenuButton(id: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('.cabinet-menu-trigger')]
    .find(button => button.closest<HTMLElement>('.cabinet-card')?.dataset.cabinetId === id);
}

function openCabinetMenu(id: string, request: ContextMenuRequest): void {
  if (selectedId !== id) select(id);
  const focus = cabinetMenuButton(id) ?? request.returnFocus;
  showContextMenu({ ...request, ...(focus ? { returnFocus: focus } : {}), label: `${id} 柜体操作`, items: [
    { label: '3D 中查看', run: () => { selectedId = id; midScope = 'cabinet'; midTab = '3d'; holeInspection = false; selectedHole = null; mobilePanel = 'mid'; render(); } },
    { label: '生成孔位（默认三合一）', run: () => void generateCamHoles(id) },
    { label: '3D 孔位检查', run: () => { selectedId = id; midScope = 'cabinet'; midTab = '3d'; holeInspection = true; selectedHole = null; mobilePanel = 'mid'; render(); } },
    { separator: true },
    { label: '复制柜体', run: () => void duplicateCabinet(id) },
    { label: '重命名…', run: () => void renameCabinet(id) },
    { label: '删除柜体', danger: true, run: () => void deleteCabinet(id) },
  ] });
}

function openPanelMenu(cabinetId: string, request: PanelContextRequest): void {
  const cab = view?.cabinets.find(c => c.id === cabinetId);
  const panel = cab?.panels.find(p => p.panelKey === request.panelKey);
  if (!cab || !panel) return;
  const edge = panel.settings?.edgeband.effective ?? panel.edges;
  const info = `${request.panelKey}\t${request.name}\t${panel.length}×${panel.width}×${panel.thickness}\t${panel.material}\t${panel.grain}\t${edge.F}/${edge.B}/${edge.L}/${edge.R}`;
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(info);
      else {
        const input = document.createElement('textarea'); input.value = info; input.style.position = 'fixed'; input.style.opacity = '0';
        document.body.append(input); input.select(); const ok = document.execCommand('copy'); input.remove();
        if (!ok) throw new Error('浏览器未提供剪贴板权限');
      }
      banner('板件信息已复制');
    } catch (error) { banner(`复制失败：${error instanceof Error ? error.message : String(error)}`, true); }
  };
  const choose = () => choosePanel(request.panelKey, request.entityId);
  showContextMenu({ ...request, label: `${request.name} 板件操作`, items: [
    { label: '3D 中定位', disabled: !request.entityId, run: () => { choose(); midScope = 'cabinet'; holeInspection = false; midTab = '3d'; mobilePanel = 'mid'; render(); } },
    { label: '生成本柜孔位（默认三合一）', run: () => void generateCamHoles(cabinetId) },
    { label: '3D 孔位检查', run: () => { choose(); midScope = 'cabinet'; holeInspection = true; midTab = '3d'; mobilePanel = 'mid'; render(); } },
    { label: '孔位核对 / 打印标签', run: () => { choose(); switchTab('holes'); } },
    { separator: true },
    { label: '设置此板…', run: () => { choose(); focusBoardSettings(); } },
    { label: '复制板件信息', run: () => void copy() },
  ] });
}

function openPanelMenuFrom3d(entityId: string, request: ContextMenuRequest): void {
  const cab = view?.cabinets.find(candidate => candidate.entities.some(entity => entity.entityId === entityId));
  const entity = cab?.entities.find(candidate => candidate.entityId === entityId);
  const panel = cab?.panels.find(candidate => candidate.panelId === entity?.panelId);
  if (!cab || !entity || !panel) return;
  // 整体视图中右键任何柜体的板件，都先切换当前柜并同步清单选中态。
  selectedId = cab.id;
  syncHash(cab.id);
  const panelKey = panel.panelKey ?? `${cab.id}/${panel.panelId}`;
  choosePanel(panelKey, entityId);
  openPanelMenu(cab.id, { ...request, panelKey, entityId, name: panel.name, qty: panel.qty });
}

/**
 * One-click convenience for the only generic generator currently supported.
 * It enables the verified cam rule for explicitly declared module connections,
 * then opens the read-only 3D inspector. It never infers joints from box shape.
 */
async function generateCamHoles(cabinetId = selectedId): Promise<void> {
  if (!view) return;
  if (!cabinetId) { banner('先选择一个柜体，再生成孔位', true); return; }
  const cabinet = view.cabinets.find(c => c.id === cabinetId);
  if (!cabinet) { banner(`找不到柜体：${cabinetId}`, true); return; }
  selectedId = cabinetId;
  if (cabinet.evalError?.code === 'RULES_LIB_MISMATCH') {
    switchTab('holes'); banner('孔位规则内容已变化；请先在孔位页核对并显式接受当前规则', true); return;
  }
  if (!cabinet.holeInfo) {
    switchTab('holes');
    banner('此柜型未声明连接或加工需求；不能只凭外形猜孔位，请先配置经过核实的连接规则', true);
    return;
  }

  let result: ViewResult = view;
  if (!(view.rulesLib?.enabled ?? []).includes('cam_d12')) {
    const response = await send({ action: 'set_rules_lib', op: 'enable', ids: ['cam_d12'] });
    if (isErr(response)) { showError(response); return; }
    result = response;
  }
  rerender(result);
  midScope = 'cabinet'; midTab = '3d'; holeInspection = true; selectedHole = null; mobilePanel = 'mid'; render();

  const updated = result.cabinets.find(c => c.id === cabinetId);
  const holeCount = updated?.holeInfo?.holes.length ?? 0;
  const unsupportedCount = updated?.holeInfo?.unsupported.length ?? 0;
  if (updated?.holeInfo?.state === 'invalid') {
    banner('孔位几何校验失败；请检查 3D 孔位检查与孔位核对页中的错误，当前不可导出', true);
  } else if (holeCount === 0) {
    banner('没有生成孔位：请检查模板是否声明了三合一连接及有效站位；未配置连接不会自动补孔', true);
  } else if (unsupportedCount > 0 || updated?.holeInfo?.state === 'partial') {
    banner(`已生成 ${holeCount} 个已配置孔；另有 ${unsupportedCount} 项加工需求未配置，请勿当作完整孔位`, true);
  } else {
    banner(`已按模板连接生成 ${holeCount} 个孔，并开启 3D 孔位检查`);
  }
}

async function setParam(key: string, value: number): Promise<void> {
  if (!selectedId) return;
  await run({ action: 'set_param', id: selectedId, key, value });
}

// 位姿表单（spec §5）：失焦/变更即发 set_instance（T3 命令），rotY 限定 0/90/180/270
function buildInstanceForm(cab: ViewResult['cabinets'][number]): HTMLElement {
  const box = document.createElement('div');
  box.className = 'param-form instance-form';
  box.append(el('h3', 'col-title', '位姿（mm / °）'));
  const readNum = (input: HTMLInputElement) => Number(input.value) || 0;
  const submit = (get: () => { x: number; y: number; z: number; rotY: 0 | 90 | 180 | 270 }) =>
    void run({ action: 'set_instance', id: cab.id, ...get() });
  for (const axis of ['x', 'y', 'z'] as const) {
    const row = el('div', 'param-row', '');
    row.append(el('label', 'param-label', axis.toUpperCase()));
    const input = document.createElement('input');
    input.type = 'number';
    input.step = '1';
    input.dataset.inst = axis;
    input.value = String(cab.instance[axis]);
    input.addEventListener('change', () =>
      submit(() => ({ x: readNum(input), y: cab.instance.y, z: cab.instance.z, rotY: cab.instance.rotY })));
    row.append(input);
    box.append(row);
  }
  const row = el('div', 'param-row', '');
  row.append(el('label', 'param-label', 'RotY'));
  const sel = document.createElement('select');
  sel.dataset.inst = 'rotY';
  for (const r of [0, 90, 180, 270] as const) {
    const o = document.createElement('option');
    o.value = String(r);
    o.textContent = String(r);
    if (r === cab.instance.rotY) o.selected = true;
    sel.append(o);
  }
  sel.addEventListener('change', () =>
    submit(() => ({ ...cab.instance, rotY: Number(sel.value) as 0 | 90 | 180 | 270 })));
  row.append(sel);
  box.append(row);
  return box;
}

// 点选高亮联动（spec §5）：3D pick ↔ 板件表行双向；不整页重渲染（保相机机位）
function syncEntitySelection(entityId: string | null): void {
  selectedEntityId = entityId;
  const cab = view?.cabinets.find(c => c.id === selectedId);
  const entity = cab?.entities.find(e => e.entityId === entityId);
  selectedPanelKey = entity && cab ? `${cab.id}/${entity.panelId}` : null;
  canvas3dHandle?.setSelected(entityId);
  let targetRow: HTMLTableRowElement | null = null;
  document.querySelectorAll<HTMLTableRowElement>('.panel-list tr[data-entity-id], .panel-list tr[data-panel-key]').forEach(tr => {
    const on = entityId !== null && tr.dataset.entityId === entityId;
    const panelOn = selectedPanelKey !== null && tr.dataset.panelKey === selectedPanelKey;
    tr.classList.toggle('selected', on);
    tr.classList.toggle('panel-active', panelOn);
    if (on) targetRow = tr;
  });
  refreshPanelSettings();
  saveViewState();
  (targetRow as HTMLTableRowElement | null)?.scrollIntoView?.({ block: 'nearest' });
  if (midTab === 'holes') { const pane = document.querySelector<HTMLElement>('.mid-pane'); if (pane) { pane.textContent = ''; renderHoles(pane); } }
}

/**
 * 深链：`#/cab/<柜体id>` 直接打开某个柜的 3D。
 * 用途是内测时把地址编进标签二维码——手机同 WiFi 扫一下就跳到那个柜。
 * 找不到该柜就把那个 id 返回给调用方去提示（界面保持原状，不报错卡住）。
 */
function applyDeepLink(): string | null {
  deepLinkNotice = null;
  const m = /^#\/cab\/(.+)$/.exec(location.hash);
  if (!view) return null;
  const requestedCabinet = new URLSearchParams(location.search).get('focusCabinet');
  if (!m && !requestedCabinet) return null;
  let id: string;
  try { id = requestedCabinet ?? decodeURIComponent(m![1]!); }
  catch { return '（链接中的柜体编号无效）'; }
  if (!view.cabinets.some(c => c.id === id)) return id;
  selectedId = id;
  midTab = '3d'; midScope = 'cabinet'; holeInspection = false;
  selectedEntityId = null; selectedPanelKey = null;
  const requestedBoard = new URLSearchParams(location.search).get('focusBoard');
  if (requestedBoard) {
    const cabinet = view.cabinets.find(c => c.id === id)!;
    const panel = cabinet.panels.find(p => p.panelKey === requestedBoard || p.panelId === requestedBoard ||
      requestedBoard.startsWith(`${p.panelId}#`) || requestedBoard.startsWith(`${p.panelKey}#`));
    if (!panel) deepLinkNotice = `板件「${requestedBoard}」不在柜体「${id}」中，未改选其他板件`;
    else {
      selectedPanelKey = panel.panelKey;
      const entity = cabinet.entities.find(e => e.entityId === requestedBoard || e.panelId === panel.panelId ||
        requestedBoard.startsWith(`${e.entityId}#`));
      selectedEntityId = entity?.entityId ?? null;
    }
  }
  mobilePanel = 'mid';   // 扫标签来的人要看的就是 3D，别让他自己找（窄屏才生效）
  return null;
}

/** 选中柜体时把 hash 同步成深链，刷新/转发都还能落到同一个柜。 */
function syncHash(id: string | null): void {
  try {
    if (id) {
      const want = `#/cab/${encodeURIComponent(id)}`;
      if (location.hash !== want) history.replaceState(null, '', want);
    } else if (location.hash) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  } catch { /* file:// 或受限环境不给写就不写，点选照常 */ }
}

function select(id: string | null): void {
  selectedId = id;
  selectedEntityId = null;   // 换柜即清高点选（实体属于旧柜）
  selectedHole = null;
  mobilePanel = id ? 'mid' : 'left';   // 窄屏：点了柜就跳到 3D；删空了退回列表
  syncHash(id);
  render();
}

// ---------- 项目操作 ----------

async function save(): Promise<void> {
  let meta;
  try { meta = await getWorkspaceMeta(); }
  catch (e) { banner(`读取项目状态失败：${(e as Error).message}`, true); return; }
  const defaultName = meta?.savedBasename?.replace(/\.json$/i, '') ?? '';
  const enteredName = await askText('保存项目', defaultName, '已存项目请保持原名；改名请用“另存为”');
  if (!enteredName) return;
  try {
    const name = defaultName ? enteredName : cuttingProjectName(enteredName);
    const result = await saveProject(name);
    banner(result.catalogPending ? `已保存 ${name}.json；项目目录索引待恢复，请重新打开项目菜单后确认` : `已保存 ${name}.json`, result.catalogPending);
  }
  catch (e) { banner(`保存失败：${(e as Error).message}`, true); }
}

async function saveAs(): Promise<void> {
  const enteredName = await askText('拆单另存为', '', '生成独立副本 · 自动加“拆单”标识，原项目不变');
  if (!enteredName) return;
  try {
    const name = cuttingProjectName(enteredName);
    const result = await saveProjectAs(name);
    banner(result.catalogPending ? `已另存 ${name}.json；项目目录索引待恢复` : `已另存 ${name}.json`, result.catalogPending);
  } catch (e) { banner(`另存失败：${(e as Error).message}`, true); }
}

async function confirmReplaceProject(): Promise<'discard' | 'cancel' | null> {
  let meta;
  try { meta = await getWorkspaceMeta(); }
  catch (e) { banner(`读取项目状态失败：${(e as Error).message}`, true); return null; }
  if (!meta?.dirty) return 'cancel';
  const choice = await askChoice('当前拆单有未保存修改', ['保存并继续', '不保存继续', '取消']);
  if (choice === '不保存继续') return 'discard';
  if (choice !== '保存并继续') return null;
  const existingName = meta.savedBasename?.replace(/\.json$/i, '') ?? '';
  const enteredName = existingName || await askText('先保存当前拆单', '', '项目名 · 自动加“拆单”标识');
  if (!enteredName) return null;
  try {
    const name = existingName || cuttingProjectName(enteredName);
    const result = await saveProject(name);
    if (result.catalogPending) {
      banner(`已保存 ${name}.json，但项目目录索引待恢复；已取消切换，请重新打开项目菜单后确认`, true);
      return null;
    }
    banner(`已保存 ${name}.json，继续切换项目`);
    return 'cancel';
  } catch (e) {
    banner(`保存失败，已取消切换：${(e as Error).message}`, true);
    return null;
  }
}

async function open(): Promise<void> {
  let names: string[];
  try { names = await listProjects(); }
  catch { return banner('本机服务掉线', true); }
  if (names.length === 0) return banner('项目目录为空');
  const name = await askChoice('打开本机项目', names);
  if (!name) return;
  const discardPolicy = await confirmReplaceProject();
  if (discardPolicy === null) return;
  try {
    const r = await openProjectWithPolicy(name, discardPolicy);
    if (isErr(r)) return showError(r);
    resetNestSnapshot();   // 打开项目清排样缓存（服务端 nestResult 一并重置，spec §8）
    select(null);
    rerender(r, true);
    banner(`已打开 ${name}`);
  } catch (error) { banner(`打开失败：${error instanceof Error ? error.message : String(error)}`, true); }
}

async function importProject(): Promise<void> {
  try {
    const file = await chooseProjectText(); if (!file) return;
    const discardPolicy = await confirmReplaceProject(); if (discardPolicy === null) return;
    const r = await importProjectJson(file.text, discardPolicy);
    if (isErr(r)) return showError(r);
    resetNestSnapshot(); select(null); rerender(r, true); banner(`已导入 ${file.name}`);
  } catch (error) { banner(`导入失败：${error instanceof Error ? error.message : String(error)}`, true); }
}

function download(filename: string, text: string, type: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

// 导出 CSV / 项目 JSON：export_cutlist 的 payload（toProjectJson/toCsv 同源出口）
async function exportPayload(): Promise<{ csv: string; project: string } | null> {
  try {
    const r = await send({ action: 'export_cutlist' });
    if (isErr(r)) { showError(r); return null; }
    return (r as ViewResult & { payload?: { csv: string; project: string } }).payload ?? null;
  } catch { banner('本机服务掉线', true); return null; }
}

async function exportCsv(): Promise<void> {
  const p = await exportPayload();
  if (p) { download('cutlist.csv', p.csv, 'text/csv'); banner(window.dshDesktop ? '料单已生成，请选择保存位置' : '已导出 cutlist.csv'); }
}

async function downloadProject(): Promise<void> {
  const p = await exportPayload();
  if (p) { download('拆单项目.json', p.project, 'application/json'); banner(window.dshDesktop ? '拆单项目已生成，请选择保存位置' : '已下载 拆单项目.json'); }
}

let exportingHoles = false;   // 导出互斥：连点第二次不再假报「已过期」（审查 P2-5）
async function exportHoles(): Promise<void> {
  if (exportingHoles) return;
  exportingHoles = true;
  const requestedEpoch = viewEpoch;
  try {
    const result = await send({ action: 'export_holes', ...(holeAllowPartial ? { allowPartial: true } : {}) });
    if (isErr(result)) return showError(result);
    const payload = (result as ViewResult & { payload?: { csv: string; json: string } }).payload;
    if (!payload) return banner('孔位导出响应缺少CSV与清单', true);
    const manifest = JSON.parse(payload.json) as { revision: number; rulesLib: string | null; status: string };
    if (!view || viewEpoch !== requestedEpoch || result.revision < view.revision || manifest.revision < view.revision) return banner('孔位结果已过期，请重新导出', true);
    if (view.cabinets.some(c => c.evalError || c.holeInfo?.state === 'invalid' || c.holeInfo?.state === 'disabled'))
      return banner('当前孔位不可导出，请先处理错误', true);
    rerender(result);
    if (manifest.revision !== view!.revision || manifest.rulesLib !== (view!.rulesLib?.fingerprint ?? null))
      return banner('孔位结果已过期，请重新导出', true);
    const suffix = manifest.status === 'partial' ? '.partial' : '';
    download(`holes${suffix}.csv`, payload.csv, 'text/csv');
    download(`holes${suffix}.manifest.json`, payload.json, 'application/json');
    lastHoleExport = { revision: manifest.revision, rulesLib: manifest.rulesLib };
    render();
    banner(`${window.dshDesktop ? '孔位CSV与清单已生成，请选择保存位置' : '已导出孔位CSV与清单'} · ${manifest.status} · r${manifest.revision}`);
  } catch (error) { banner(`孔位导出失败：${error instanceof Error ? error.message : String(error)}`, true); }
  finally { exportingHoles = false; }
}
// ---------- 打孔标签（spec 2026-10-21 标签缩略图设计 §2.2/§2.3/§4） ----------
// 内容级核对失败一律 banner 拒绝，不降级出裸标签；一期 machineCode/qrUrl 恒 null（内部核对标签）。

// view.cabinets → verify 输入：panelId 用完整 panelKey（含柜前缀，与 NestPlacement.panelId 同源），
// 禁止靠字符串斜杠规则反推（PanelView.panelKey 注释的合同）。
function labelVerifyPanels(cabinets: ViewResult['cabinets']): LabelVerifyPanel[] {
  return cabinets.flatMap(cab => cab.panels.map(p => ({
    panelId: p.panelKey, cabinetId: cab.id, qty: p.qty,
    length: p.length, width: p.width, thickness: p.thickness, material: p.material, grain: p.grain,
    edgeband: { ...p.settings.edgeband.effective },
  })));
}

// 精确查找：cab.id + panelKey 全等，禁拆 # / 前缀猜测（Global Constraints）；闸④已保证
// placement.panelId 与源 panel 一致，查不到 = 数据断裂，throw 拒绝（不静默拿错板）。
function labelPanelOf(cabinets: ViewResult['cabinets'], panelId: string,
  cabinetId: string): ViewResult['cabinets'][number]['panels'][number] {
  for (const cab of cabinets) {
    if (cab.id !== cabinetId) continue;
    const panel = cab.panels.find(p => p.panelKey === panelId);
    if (panel) return panel;
  }
  throw new Error(`placement 指向的板 ${cabinetId}/${panelId} 在料单中不存在（panelId 必须精确等于 panelKey），拒绝生成标签`);
}

// 排样拍平项 → 共享生成核输入。完整实例 ID 原样保留（禁截断/重编号）；缩略图照 placements 画、当前件唯一实心黑。
// panel 由 labelPanelOf 精确查找保证存在；文字一律取成品口径（spec §2.1：文字=成品、缩略图=开料，不混写）。
function labelBoardInputOf(item: LabelBatchItem, nestResult: NestResult,
  panel: ViewResult['cabinets'][number]['panels'][number]): LabelBoardInput {
  const group = nestResult.groups[item.groupIndex]!;
  const sheet = group.sheets.find(s => s.index === item.sheetIndex)!;
  return {
    srcId: item.srcId,
    panelName: panel.name,
    ...labelFabricationFields(item.srcId, panel, panel.settings.edgeband.effective, panel.labelMark,
      panel.settings.machiningFace.value),
    machineCode: null,   // 一期无持久化机床板号映射 → 内部核对标签（不画假 Code128，spec §2.2）
    sheetNo: item.sheetNo,
    sheet: { pageW: nestResult.sheet.L, pageH: nestResult.sheet.W,
      material: group.material, thickness: group.thickness,
      rects: sheet.placements.map(p => ({ x: p.x, y: p.y, w: p.w, h: p.h,
        active: p.srcId === item.srcId, rotated: p.rotated })) },
    qrUrl: null,         // 二期 /v/ token 落地前不出 QR（lanAddress 一期只持久化）
  };
}

// 单张与整单同一核对核：冻结入口快照 → 现算料单指纹 → verify（版本/指纹/实例多重集/逐 placement）。
async function labelBatchInputs(): Promise<{ inputs: LabelBoardInput[]; paper: ReturnType<typeof resolvePaper>; rev: number }> {
  if (!view) throw new Error('项目尚未加载');
  const epoch = viewEpoch;
  const frozenView = structuredClone(view);
  const entrySnap = getNestSnapshot();
  const rev = latestRevision(frozenView.revision, entrySnap);
  const { paperId } = getLabelSettings();
  const paper = LABEL_PAPERS.find(candidate => candidate.id === paperId) ?? resolvePaper();
  const sourceNest = entrySnap.result;
  if (!sourceNest) throw new Error('没有排样结果——请先在「排样」页重新排样，再生成打孔标签');
  const nestResult = structuredClone(sourceNest);
  const r = await send({ action: 'export_cutlist' });
  if (isErr(r)) throw new Error(`${r.error.code}: ${r.error.message}`);
  if (r.revision !== rev) throw new Error('生成期间项目已更新，请重试');
  const csv = (r as ViewResult & { payload?: { csv?: string } }).payload?.csv;
  if (typeof csv !== 'string' || !csv) throw new Error('export_cutlist 响应缺少料单 CSV，无法核对内容指纹');
  const currentCutlistHash = await sha256Hex(csv);
  const currentModuleDeps = Object.fromEntries(frozenView.cabinets.map(c =>
    [c.moduleId, { version: c.moduleVersion, hash: c.moduleHash }]));
  const items = verifyNestForLabels({ nest: nestResult, currentRevision: rev, currentCutlistHash,
    currentModuleDeps, panels: labelVerifyPanels(frozenView.cabinets),
    edgebandThick: { F: frozenView.edgebandThick, B: frozenView.edgebandThick, L: frozenView.edgebandThick, R: frozenView.edgebandThick } });
  if (!view || viewEpoch !== epoch || latestRevision(view.revision, getNestSnapshot()) !== rev ||
      getNestSnapshot().result !== sourceNest)
    throw new Error('生成期间项目已更新，请重试');
  return { inputs: items.map(item => labelBoardInputOf(item, nestResult,
      labelPanelOf(frozenView.cabinets, item.placement.panelId, item.placement.cabinetId))), paper, rev };
}

// 单张与批量共用同一打印文档出口；单张预览完成后由用户点击，保留浏览器用户手势。
async function openLabelPrintPage(html: string, revision: number, paper: LabelPaper): Promise<void> {
  try {
    if (window.dshDesktop) banner(`请在系统打印框核对 ${paperSizeText(paper)}、单面、缩放 100%。驱动可能沿用原预置。`);
    const result = await printLabelDocument(html, revision, paper.id);
    if (result) banner(result.message, result.status === 'error');
  } catch (error) { banner(`标签打印失败：${error instanceof Error ? error.message : String(error)}`, true); }
}

async function printBoardLabel(board: Board2DView): Promise<void> {
  try {
    const { inputs, paper, rev } = await labelBatchInputs();
    const input = inputs.find(i => i.srcId === board.boardId);
    if (!input) throw new Error(`当前板 ${board.boardId} 不在排样结果中（排样可能已过期），请重新排样`);
    const html = labelPrintHtml([input], paper);
    const holder = el('div', 'holes-label', '');
    holder.append(labelSvgElement(input, paper));
    const print = el('button', 'btn small', '打印此标签') as HTMLButtonElement;
    print.addEventListener('click', () => {
      if (!view || latestRevision(view.revision, getNestSnapshot()) !== rev)
        return banner('标签预览已过期，请重新生成', true);
      void openLabelPrintPage(html, rev, paper);
    });
    holder.append(print);
    const box = document.querySelector('.holes-view');
    box?.querySelector('.holes-label')?.remove();
    box?.append(holder);
    banner(`已生成打孔标签（内部核对 · 无机床码）· 排版 ${input.sheetNo} · ${paper.id}`);
  } catch (error) {
    banner(`打孔标签生成失败：${error instanceof Error ? error.message : String(error)}`, true);
  }
}

async function printAllLabels(): Promise<void> {
  try {
    const { inputs, paper, rev } = await labelBatchInputs();
    const html = labelPrintHtml(inputs, paper);
    if (!window.dshDesktop) banner(`已生成整单标签打印页：${inputs.length} 张 · ${paper.id}（新标签页中打印，缩放 100%）`);
    await openLabelPrintPage(html, rev, paper);
  } catch (error) {
    banner(`整单标签生成失败：${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function renderHoles(pane: HTMLElement): void {
  try { renderHolesInner(pane); }
  catch (error) {   // 单块板/单柜画不出来只降级本页，不把整页渲染链打断（审查 P2-7）
    pane.textContent = '';
    const box = el('div', 'holes-view', ''); pane.append(box);
    box.append(el('div', 'holes-stale', `核对图渲染失败：${error instanceof Error ? error.message : String(error)}`));
    box.append(el('div', 'holes-note', '其它柜体与 3D 视图不受影响；请检查该柜板件轮廓/孔位数据'));
  }
}
function renderHolesInner(pane: HTMLElement): void {
  const box = el('div', 'holes-view', ''); box.dataset.revision = String(view!.revision); pane.append(box);
  const cab = view!.cabinets.find(c => c.id === selectedId);
  const info = cab?.holeInfo;
  const labels = { ok: '已配置孔位', partial: '部分配置，仍有加工需求未配置', invalid: '孔位无效，导出已阻断', disabled: '孔位规则未启用' };
  box.append(el('div', `holes-state ${info?.state === 'invalid' ? 'error-text' : ''}`,
    `${info ? labels[info.state] : cab ? '此模板未声明孔位，当前仅显示板件轮廓' : '未选择柜体（项目级导出与规则开关仍可用）'} · r${view!.revision}`));
  const tools = el('div', 'holes-tools', ''); box.append(tools);
  if (!view!.rulesLib?.enabled.length) {
    const enable = el('button', 'btn small', '启用三合一规则');
    enable.addEventListener('click', () => void run({ action: 'set_rules_lib', op: 'enable', ids: ['cam_d12'] })); tools.append(enable);
  } else {
    const disable = el('button', 'btn small', '禁用孔位规则');
    disable.addEventListener('click', () => void run({ action: 'set_rules_lib', op: 'disable', ids: view!.rulesLib!.enabled })); tools.append(disable);
    if (view!.cabinets.some(c => c.evalError?.code === 'RULES_LIB_MISMATCH')) {   // 规则库是全局的（审查 P2-3）
      const accept = el('button', 'btn small', '接受当前规则内容');
      accept.addEventListener('click', () => void run({ action: 'set_rules_lib', op: 'accept', ids: view!.rulesLib!.enabled })); tools.append(accept);
    }
  }
  const option = (text: string, key: string, checked: boolean, change: (value: boolean) => void) => {
    const label = el('label', 'holes-option', ''); const input = document.createElement('input'); input.type = 'checkbox';
    input.checked = checked; input.dataset.holes = key;
    input.addEventListener('change', () => { change(input.checked); saveViewState(); pane.textContent = ''; renderHoles(pane); });
    label.append(input, document.createTextNode(text)); tools.append(label);
  };
  option('距边尺寸', 'dimensions', holeShowDims, value => { holeShowDims = value; });
  option('径深标注', 'depth', holeShowDepth, value => { holeShowDepth = value; });
  option('允许部分结果', 'partial', holeAllowPartial, value => { holeAllowPartial = value; });
  const output = el('button', 'btn small', '导出孔位 CSV+清单') as HTMLButtonElement;
  output.title = '导出当前项目全部柜体，CSV与状态清单必须一起保留';
  output.disabled = view!.cabinets.some(c => c.evalError || c.holeInfo?.state === 'invalid' || c.holeInfo?.state === 'disabled' ||
    (c.holeInfo?.state === 'partial' && !holeAllowPartial));
  output.addEventListener('click', () => void exportHoles()); tools.append(output);
  const reviewButton = el('button', 'btn small', '局部孔位检查') as HTMLButtonElement;
  reviewButton.title = '复核已声明的三合一孔组，并提示轴对齐矩形板对杯孔口的直接遮挡；不判断工具空间或安装顺序';
  reviewButton.disabled = !cab || !getWorkspaceContextSnapshot();
  reviewButton.addEventListener('click', () => {
    if (!cab || !view) return;
    const revision = view.revision, epoch = viewEpoch, cabinetId = cab.id;
    reviewButton.disabled = true; reviewButton.textContent = '检查中…';
    void checkWorkspaceHoleReview(cabinetId).then(report => {
      if (!view || view.revision !== revision || epoch !== viewEpoch || selectedId !== cabinetId) return;
      result.replaceChildren();
      result.append(el('strong', '', `局部检查：${report.status === 'completed' ? '本范围已检查' : report.status === 'partial' ? '部分检查' : '存在错误'}`));
      for (const check of report.checks) result.append(el('p', '', `${check.id} · ${check.status} · 检查 ${check.checkedCount} · 跳过 ${check.skippedCount}${check.reason ? ` · ${check.reason}` : ''}`));
      for (const issue of report.issues) {
        const item = el('p', issue.severity === 'error' ? 'hole-inspector-error' : 'hole-inspector-note',
          `${issue.severity === 'error' ? '错误' : '条件提示'} · ${issue.code} · ${issue.boardIds.join(' / ')} · ${issue.message}`);
        if (issue.boardIds[0]) { item.tabIndex = 0; item.title = '点击定位第一块关联板件'; item.addEventListener('click', () => { midTab = '3d'; holeInspection = true; syncEntitySelection(issue.boardIds[0]!); render(); }); }
        result.append(item);
      }
      result.append(el('p', 'holes-note', report.notChecked.join('；')));
    }).catch(error => { result.replaceChildren(el('p', 'hole-inspector-error', `检查未完成：${(error as Error).message}`)); })
      .finally(() => { reviewButton.disabled = !getWorkspaceContextSnapshot(); reviewButton.textContent = '局部孔位检查'; });
  }); tools.append(reviewButton);
  const result = el('section', 'hole-review-result', ''); box.append(result);
  if (lastHoleExport && (lastHoleExport.revision !== view!.revision || lastHoleExport.rulesLib !== (view!.rulesLib?.fingerprint ?? null)))
    box.append(el('div', 'holes-stale', `上次孔位导出已过期（r${lastHoleExport.revision}），请重新导出`));
  if (!cab) { box.append(el('div', 'empty', '选中左侧柜体，查看单板结构与孔位')); return; }   // 项目级操作已在上面渲染
  if (cab.evalError) { box.append(el('div', 'cabinet-error', cab.evalError.message)); return; }
  if (info?.errors.length) {
    const list = el('ul', 'holes-errors', '');
    for (const error of info.errors) list.append(el('li', '', `${error.code} · ${error.boardId ?? error.connectionId ?? error.requirementId ?? ''} · ${error.message}`)); box.append(list);
  }
  if (info?.unsupported.length) {
    const detail = document.createElement('details'); detail.className = 'holes-unsupported';
    detail.append(el('summary', '', `未配置加工需求 ${info.unsupported.length} 项`));
    for (const missing of info.unsupported) detail.append(el('div', '',
      `${'connectionId' in missing ? missing.connectionId : `${missing.requirementId} · ${missing.kind} ×${missing.quantity}`} · ${missing.message ?? missing.reason}`)); box.append(detail);
  }
  const boards = cab.boards2D ?? [];
  if (!boards.length) { box.append(el('div', 'empty', '没有可核对的板件轮廓')); return; }
  // 默认核对第一块板只作本页局部选择；不写回全局选中，避免切回 3D 出现「幽灵高亮」（审查 P2-9）
  const board = boards.find(b => b.boardId === selectedEntityId) ?? boards[0]!;
  const select = document.createElement('select'); select.dataset.holes = 'board'; select.setAttribute('aria-label', '核对板件');
  for (const b of boards) { const option = document.createElement('option'); option.value = b.boardId; option.textContent = `${b.boardId} · ${b.name}`; option.selected = b.boardId === board.boardId; select.append(option); }
  select.addEventListener('change', () => syncEntitySelection(select.value)); tools.prepend(select);
  // 打孔标签：冻结入口快照 → 内容级核对（版本/料单指纹/实例多重集）→ 内部核对标签内嵌预览；
  // 任一步失败 banner 拒绝，不降级出裸标签（spec §2.3）。
  const printBtn = el('button', 'btn small', '打孔标签') as HTMLButtonElement;
  printBtn.title = '按所选纸型生成当前板的打孔标签（排样缩略图 + 内部核对；无机床码映射不出生产条码）';
  printBtn.addEventListener('click', () => void printBoardLabel(board));
  tools.prepend(printBtn);
  const flip = el('button', 'btn small', '翻面 A/B'); flip.addEventListener('click', () => { holeFace = holeFace === 'A' ? 'B' : 'A'; saveViewState(); pane.textContent = ''; renderHoles(pane); }); tools.append(flip);
  if (info?.state === 'invalid') box.append(el('div', 'holes-stale', '整柜孔位已清空，下图只保留当前板件结构'));
  // M4-A3：轮廓诊断（只读）。合法显示段数/面积；不合法/含弧段就当场说清楚，不等导出才炸
  const diag = diagnoseOutline(board.outline as never);
  box.append(el('div', `holes-note${diag.ok ? '' : ' error-text'}`, `轮廓：${diag.messages.join('；')}${diag.ok ? ' · 可用于 3D 真形' : ' · 3D 回退矩形'}`));
  box.append(boardSvg({ ...board, face: holeFace }, { showEdgeDims: holeShowDims, showDepthText: holeShowDepth }));
  if (info?.warnings.length) box.append(el('div', 'holes-note', [...new Set(info.warnings)].join('；')));
  box.append(el('div', 'holes-note', '孔与槽、五金避让及安装顺序尚未检查；孔体检查仅覆盖已生成的同板面孔和边孔 · 3D 按矩形外包显示，缺口以本页2D轮廓为准'));
}

// ---------- 中栏：3D / 排样 切换（spec §4） ----------

function switchTab(tab: '3d' | 'nest' | 'holes'): void {
  midTab = tab;
  render();
}

const HOLE_NAME: Record<HoleView['kind'], string> = { HoleV: '面孔', HoleH: '边孔', SlotL: '长槽轴线' };
const HOLE_STATE: Record<NonNullable<NonNullable<ViewResult['cabinets'][number]['holeInfo']>['state']>, string> = {
  ok: '已配置', partial: '部分配置', invalid: '无效', disabled: '规则未启用',
};
function renderHoleInspector(pane: HTMLElement, cabinets: ViewResult['cabinets']): () => void {
  const box = el('section', 'hole-inspector', '');
  box.setAttribute('aria-live', 'polite');
  pane.append(box);
  const refresh = () => {
    box.replaceChildren();
    const holes = cabinets.flatMap(c => (c.boards2D ?? []).flatMap(b => b.holes));
    box.append(el('h3', '', `孔位检查 · ${holes.length} 个孔`));
    const typeCounts = (['HoleV', 'HoleH', 'SlotL'] as const).map(kind => `${HOLE_NAME[kind]} ${holes.filter(h => h.kind === kind).length}`);
    box.append(el('p', '', typeCounts.join('　')));
    const status = cabinets.map(c => `${c.id}：${c.holeInfo ? HOLE_STATE[c.holeInfo.state] : '模板未声明孔位'}`);
    box.append(el('p', 'hole-inspector-status', status.join('　·　') || '未选择柜体'));
    for (const cab of cabinets) {
      for (const error of cab.holeInfo?.errors ?? []) {
        const location = error.boardId ?? error.connectionId ?? error.requirementId;
        box.append(el('p', 'hole-inspector-error', `${cab.id}${location ? ` · ${location}` : ''} · ${error.code} · ${error.message}`));
      }
      if (cab.holeInfo?.unsupported.length) box.append(el('p', 'hole-inspector-note', `${cab.id} 尚有 ${cab.holeInfo.unsupported.length} 项加工需求未配置，彩色标记仅代表已生成孔。`));
    }
    box.append(el('p', 'hole-inspector-note', '孔与槽、五金避让及安装顺序尚未检查；孔体检查仅覆盖已生成的同板面孔和边孔。'));
    const legend = el('div', 'hole-inspector-legend', '');
    for (const [kind, color] of [['HoleV', '#1976d2'], ['HoleH', '#e67e22'], ['SlotL', '#8e44ad']] as const) {
      const item = document.createElement('span'); const dot = document.createElement('i'); dot.style.background = color;
      item.append(dot, document.createTextNode(`${HOLE_NAME[kind]} · ${kind}`)); legend.append(item);
    }
    box.append(legend);
    if (holes.some(h => h.kind === 'SlotL')) box.append(el('p', 'hole-inspector-note', '长槽目前显示轴线方向示意，不代表槽的真实轮廓。'));
    if (!holes.length) box.append(el('p', 'hole-inspector-note', cabinets.some(c => c.holeInfo?.state === 'invalid')
      ? '孔位几何无效，当前不显示孔标记；请查看上方错误及孔位核对页。'
      : '当前模板没有已生成的孔位；未配置/未启用的规则不会自动补孔。'));
    if (selectedHole) {
      const cab = cabinets.find(c => (c.boards2D ?? []).some(b => b.boardId === selectedHole!.boardId));
      const vector = selectedHole.worldEnd.map((v, i) => v - selectedHole!.worldStart[i]!);
      const magnitude = Math.hypot(...vector) || 1;
      const direction = vector.map(v => (v / magnitude).toFixed(2)).join(', ');
      const detail = el('div', 'hole-inspector-detail', '');
      detail.append(el('strong', '', `${selectedHole.kind} · ${HOLE_NAME[selectedHole.kind]}`));
      detail.append(el('p', '', `${selectedHole.boardId}${cab ? ` · ${cab.id}` : ''}`));
      detail.append(el('p', '', `孔径 Ø${selectedHole.diameter} mm · 深 ${selectedHole.depth} mm`));
      detail.append(el('p', '', `BAN加工面 ${selectedHole.nativeFace ?? '未指定'} · 连接参考面 ${selectedHole.face}`));
      detail.append(el('p', '', `钻向世界向量 (${direction})`));
      box.append(detail);
    } else box.append(el('p', 'hole-inspector-note', '点击彩色孔位查看板件、孔型、加工面和钻向。'));
  };
  refresh();
  return refresh;
}

// 渲染中栏当前页签内容；每次 render 重建 DOM，3D 渲染器先 dispose 防 GPU 上下文泄漏
function renderMid(pane: HTMLElement): void {
  canvas3dHandle?.dispose();
  canvas3dHandle = null;
  if (midTab === 'holes') { renderHoles(pane); return; }
  if (midTab === '3d') {
    // 窄屏一次只显示一栏：中栏被 CSS 收起来时别往 0×0 的容器里开 WebGL 上下文
    // （手机上同时活着的 GPU 上下文有限，关掉一栏就该释放）。切回「模型」会走 render() 重挂。
    if (isNarrow() && mobilePanel !== 'mid') {
      pane.append(el('div', 'empty', '点底部「模型」查看 3D'));
      return;
    }
    // 单柜聚焦：只看选中柜；整体组合：全部柜按 instance 位姿同场（T7 buildScene 数组）
    const cabs = midScope === 'all'
      ? view!.cabinets
      : view!.cabinets.filter(c => c.id === selectedId);
    const usable = cabs.filter(c => !c.evalError);   // 按柜降级：坏柜跳过（spec §7）
    const skipped = cabs.length - usable.length;
    if (usable.length === 0) {
      pane.append(el('div', 'empty', '选中左侧柜体显示 3D 预览'));
      return;
    }
    if (skipped > 0) pane.append(el('div', 'mid-hint', `${skipped} 柜求值失败已跳过`));
    if (usable.some(c => c.outlineSimplified3D)) pane.append(el('div', 'holes-note', '3D 已按真实轮廓显示缺口；弧段/非法环仍回退矩形，以本页 2D 为准'));
    const refreshHoleInspector = holeInspection ? renderHoleInspector(pane, usable) : null;
    canvas3dHandle = mountCanvas(pane, {
      onPick: entityId => { selectedHole = null; syncEntitySelection(entityId); refreshHoleInspector?.(); },
      onPickHole: hole => { selectedHole = hole; syncEntitySelection(hole.boardId); refreshHoleInspector?.(); },
      onPanelContextMenu: (entityId, request) => openPanelMenuFrom3d(entityId, request),
    });
    // 单柜传单个对象、整体传数组（buildScene 两者皆收）
    canvas3dHandle.update(midScope === 'all' ? usable : usable[0]!);
    canvas3dHandle.frame(lastStdView);
    canvas3dHandle.setOptions({ hideDoors, showGrain: holeInspection ? false : showGrain, holeInspection });
    if (selectedEntityId) canvas3dHandle.setSelected(selectedEntityId);
    refreshPickedBoardInfo();
  } else {
    const nv = mountNestView(pane, { onView: rerender });  // P2：设置变更响应交回主视图，撤销/重做按钮即时同步
    const s = getNestSnapshot();
    const rev = latestRevision(view!.revision, s);  // 视图 revision 可能滞后于快照，取真值
    // 设置/结果在排样视图内部也发过命令：谁持有的 revision 新用谁的设置
    const ns = s.revision !== null && s.revision > view!.revision ? s.settings : view!.nestSettings;
    nv.syncSettings(ns);
    // 过期水印按 revision 真值刷新；过期一旦置位，只有重新排样成功才能清除
    if (s.result) nv.show(s.result, rev);
  }
}

// ---------- 渲染 ----------

function el(tag: string, cls: string, text: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

function selectedCabinet() { return view?.cabinets.find(c => c.id === selectedId) ?? null; }
function refreshPickedBoardInfo(): void {
  const pane = document.querySelector<HTMLElement>('.mid-pane');
  if (!pane) return;
  pane.querySelector('.board-info-card')?.remove();
  if (!view || midTab !== '3d' || pane.querySelector('.hole-inspector')) return;
  const cabinets = view.cabinets.filter(c => !c.evalError && (midScope === 'all' || c.id === selectedId))
    .map(c => ({ ...c, entities: c.entities.filter(e => !hideDoors || e.kind !== 'door') }));
  const card = buildBoardInfo(cabinets, selectedEntityId, () => syncEntitySelection(null));
  if (card) pane.append(card);
}

function refreshPanelSettings(): void {
  refreshPickedBoardInfo();
  const host = document.querySelector<HTMLElement>('#board-settings');
  if (!host) return;
  const cab = selectedCabinet();
  const panel = cab?.panels.find(p => p.panelKey === selectedPanelKey) ?? null;
  host.replaceChildren(buildBoardSettings(panel, command => run(command)));
}

function choosePanel(panelKey: string, entityId: string | null): void {
  selectedHole = null;
  selectedPanelKey = panelKey;
  if (entityId) {
    syncEntitySelection(entityId);
    return;
  }
  selectedEntityId = null;
  canvas3dHandle?.setSelected(null);
  document.querySelectorAll<HTMLTableRowElement>('.panel-list tr[data-panel-key]').forEach(tr => {
    tr.classList.toggle('panel-active', tr.dataset.panelKey === panelKey);
    tr.classList.remove('selected');
  });
  refreshPanelSettings();
  if (midTab === 'holes') {
    const pane = document.querySelector<HTMLElement>('.mid-pane');
    if (pane) { pane.textContent = ''; renderHoles(pane); }
  }
  saveViewState();
}

function openSettings(): void {
  if (!view) return;
  const snapshot = view;
  const dialog = buildSettingsDialog({
    view: snapshot,
    onFocusBoard: focusBoardSettings,
    onCommand: async (command, error) => {
      const controls = [...dialog.querySelectorAll<HTMLButtonElement>('button')];
      const previousDisabled = controls.map(control => control.disabled);
      controls.forEach(control => { control.disabled = true; });
      try {
        const latest = await getState();
        if (latest.revision !== snapshot.revision) {
          dialog.close(); rerender(latest);
          banner('项目已变化，已载入最新状态；请重新打开设置', true);
          return;
        }
        const result = await send(command);
        if (isErr(result)) { error.textContent = result.error.message; return; }
        dialog.close(); rerender(result); banner('设置已应用');
      } catch (cause) {
        error.textContent = `应用失败：${cause instanceof Error ? cause.message : String(cause)}`;
      } finally {
        if (dialog.open) controls.forEach((control, i) => { control.disabled = previousDisabled[i] ?? false; });
      }
    },
  });
  const returnFocus = document.activeElement as HTMLElement | null;
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (returnFocus?.isConnected) returnFocus.focus();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function focusBoardSettings(): void {
  if (!selectedId) { banner('先从左侧选择一个柜体', true); return; }
  if (isNarrow()) mobilePanel = 'right';
  render();
  requestAnimationFrame(() => document.querySelector('#board-settings')?.scrollIntoView({ block: 'nearest' }));
}

function openStructureEditor(type:'shelves'|'doors'|'drawers'='shelves'):void {
  const cab=selectedCabinet();if(!view||!cab){banner('先选择柜体，再添加层板、门板或抽屉',true);return;}
  if(cab.evalError){banner(cab.evalError.message,true);return;}
  const dialog=buildStructureDialog(cab,view.revision,send,result=>{midTab='3d';mobilePanel='mid';rerender(result);},type);
  document.body.append(dialog);dialog.showModal();
}

function render(): void {
  const app = document.querySelector<HTMLElement>('#app');
  if (!app || !view) return;
  app.textContent = '';
  // 窄屏布局开关（宽屏 CSS 不读这两个属性；写上去只是为了手机上一栏一栏切）
  app.dataset.panel = mobilePanel;
  app.dataset.actions = actionsOpen ? '1' : '0';

  // 顶栏：撤销/重做 +「⋯」项目操作 + 横幅
  const bar = el('header', 'topbar', '');
  const undoBtn = el('button', 'btn', '↩ 撤销') as HTMLButtonElement;
  undoBtn.disabled = !view.canUndo;
  undoBtn.addEventListener('click', () => void run({ action: 'undo' }));
  const redoBtn = el('button', 'btn', '↪ 重做') as HTMLButtonElement;
  redoBtn.disabled = !view.canRedo;
  redoBtn.addEventListener('click', () => void run({ action: 'redo' }));
  // 窄屏「⋯」：把项目操作收进下拉，免得七个按钮把手机顶栏挤爆。
  // 只切 data-actions 不重渲染——重渲染会连带 dispose/重挂 3D canvas。
  const moreBtn = el('button', 'btn tm-more', '⋯') as HTMLButtonElement;
  moreBtn.title = '项目操作：保存 / 另存为 / 打开 / 导入 / 下载 / 导出';
  moreBtn.setAttribute('aria-label', '项目操作');
  moreBtn.addEventListener('click', () => {
    actionsOpen = !actionsOpen;
    app.dataset.actions = actionsOpen ? '1' : '0';
  });
  // 点完任一项就收起下拉（不再单独监听 document，少一个全局副作用）
  const actionBtn = (label: string, fn: () => void): HTMLButtonElement => {
    const b = el('button', 'btn', label) as HTMLButtonElement;
    b.addEventListener('click', () => {
      actionsOpen = false;
      app.dataset.actions = '0';
      fn();
    });
    return b;
  };
  const actions = el('div', 'tm-actions', '');
  actions.append(
    actionBtn('保存', () => void save()),
    actionBtn('另存为', () => void saveAs()),
    actionBtn('打开', () => void open()),
    actionBtn('导入', importProject),
    actionBtn('下载项目', () => void downloadProject()),
    actionBtn('导出料单 CSV', () => void exportCsv()),
    actionBtn('项目设置', openSettings),
    actionBtn('导出孔位 CSV+清单', () => void exportHoles()),
  );
  const brand = el('div', 'brand-lockup', '');
  brand.append(el('span', 'brand-mark', 'D'), el('strong', '', 'DSH 拆单'));
  const menus = buildOperatorMenus([
    { label: '项目', items: [
      { label: '保存项目…', run: () => void save() },
      { label: '另存为…', run: () => void saveAs() },
      { label: '打开项目…', run: () => void open() },
      { label: '导入项目 JSON', run: importProject },
      { label: '下载项目 JSON', run: () => void downloadProject() },
    ] },
    { label: '编辑', items: [
      { label: '撤销', run: () => void run({ action: 'undo' }), disabled: !view.canUndo },
      { label: '重做', run: () => void run({ action: 'redo' }), disabled: !view.canRedo },
      {label:'添加层板…',run:()=>openStructureEditor('shelves'),disabled:!selectedId},
      {label:'添加门板…',run:()=>openStructureEditor('doors'),disabled:!selectedId},
      {label:'添加抽屉…',run:()=>openStructureEditor('drawers'),disabled:!selectedId},
      {label:'编辑 / 删除结构部件…',run:()=>openStructureEditor(),disabled:!selectedId},
    ] },
    { label: '视图', items: [
      { label: '3D 模型', run: () => switchTab('3d'), active: midTab === '3d' },
      { label: '开料排样', run: () => switchTab('nest'), active: midTab === 'nest' },
      { label: '孔位核对', run: () => switchTab('holes'), active: midTab === 'holes' },
      { label: midScope === 'cabinet' ? '查看项目整体' : '查看单个柜体', run: () => { midScope = midScope === 'cabinet' ? 'all' : 'cabinet'; render(); } },
      { label: hideDoors ? '显示门板' : '隐藏门板', run: () => { hideDoors = !hideDoors; canvas3dHandle?.setOptions({ hideDoors, showGrain }); refreshPickedBoardInfo(); saveViewState(); }, active: hideDoors },
      { label: showGrain ? '隐藏纹向箭头' : '显示纹向箭头', run: () => { showGrain = !showGrain; canvas3dHandle?.setOptions({ hideDoors, showGrain }); saveViewState(); }, active: showGrain },
    ] },
    { label: '孔位/五金', items: [
      { label: '生成孔位（默认三合一）', run: () => void generateCamHoles() },
      { label: '木榫孔（规则待配置）', run: () => { switchTab('holes'); banner('木榫孔生成规则尚未配置；当前不会生成或导出木榫孔', true); }, disabled: true },
      { label: '3D 孔位检查', run: () => { if (!selectedId) { banner('先选择一个柜体', true); return; } midScope = 'cabinet'; midTab = '3d'; holeInspection = true; selectedHole = null; mobilePanel = 'mid'; render(); } },
      { label: '孔位核对页', run: () => switchTab('holes'), active: midTab === 'holes' },
    ] },
    { label: '生产输出', items: [
      { label: '导出料单 CSV', run: () => void exportCsv() },
      { label: '导出孔位 CSV+清单', run: () => void exportHoles() },
      { label: '打印整单标签', run: () => void printAllLabels() },
      { label: '打开孔位页以生成单板标签', run: () => switchTab('holes') },
    ] },
    { label: '设置', items: [
      { label: '项目设置…', run: openSettings },
      { label: '所选板件设置', run: focusBoardSettings, disabled: !selectedId },
    ] },
  ]);
  const bannerEl = el('div', 'banner', '');
  bannerEl.id = 'banner';
  bar.append(brand, undoBtn, redoBtn, menus, moreBtn, actions, bannerEl);

  // 左栏：柜型 + 项目柜体
  const left = el('aside', 'col left', '');
  left.append(el('h2', 'col-title', '柜型'));
  for (const item of moduleItems) {
    if (!isMeta(item)) {
      const errBox = el('div', 'module-error', `${item.error.file} · ${item.error.message}`);
      left.append(errBox);
      continue;
    }
    const card = el('div', 'module-card', '');
    card.append(el('div', 'module-name', `${item.name} v${item.version}`));
    card.append(moduleThumbnail(item));
    // R25 视觉5：卡片只放柜型名+适用尺寸+短注；完整 doc（长研究说明）收进 title
    const sizeBits = Object.entries(item.params)
      .filter(([k]) => ['K', 'S', 'G'].includes(k))
      .map(([k, d]) => `${k} ${d.min}~${d.max}`);
    if (sizeBits.length) card.append(el('div', 'module-fit', `适用 ${sizeBits.join(' · ')}`));
    const rest = item.doc.includes('。') ? item.doc.slice(item.doc.indexOf('。') + 1).trim() : item.doc;
    const short = rest.length > 72 ? `${rest.slice(0, 72)}…` : rest;
    const noteEl = el('div', 'module-doc', `${short || item.doc}（实单示例、工艺待核）`);
    noteEl.title = item.doc;   // 长说明全文悬停可见
    card.append(noteEl);
    const addBtn = el('button', 'btn small', '+ 加入项目');
    addBtn.addEventListener('click', () => void addCabinet(item));
    card.append(addBtn);
    left.append(card);
  }
  left.append(el('h2', 'col-title', '项目柜体'));
  if (view.cabinets.length === 0) left.append(el('div', 'empty', '（空）'));
  for (const cab of view.cabinets) {
    const card = el('div', `cabinet-card${cab.id === selectedId ? ' selected' : ''}`, '');
    card.dataset.cabinetId = cab.id; card.tabIndex = 0; card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `${cab.id} 柜体`);
    const title = el('div', 'cabinet-name', cab.id);
    // 整张卡可点（手机上名字那一行太窄，容易按空）；操作按钮已各自 stopPropagation
    card.addEventListener('click', () => select(cab.id));
    const ops = el('div', 'cabinet-ops', '');
    const menu = el('button', 'cabinet-menu-trigger', '⋯') as HTMLButtonElement;
    menu.type = 'button'; menu.title = `${cab.id} 快捷操作`; menu.setAttribute('aria-label', `${cab.id} 快捷操作`);
    menu.setAttribute('aria-haspopup', 'menu');
    menu.addEventListener('click', e => {
      e.stopPropagation(); const rect = menu.getBoundingClientRect();
      openCabinetMenu(cab.id, { x: rect.left, y: rect.bottom, returnFocus: menu });
    });
    ops.append(menu);
    card.append(title, ops);
    bindContextMenu(card, request => openCabinetMenu(cab.id, request));
    if (cab.evalError) card.append(el('div', 'cabinet-error', cab.evalError.message));
    left.append(card);
  }

  // 中栏：3D / 排样 页签（spec §4）
  const mid = el('main', 'col mid', '');
  const tabs = el('div', 'mid-tabs segmented', '');
  const tab3d = el('button', `btn small${midTab === '3d' ? ' active' : ''}`, '3D') as HTMLButtonElement;
  tab3d.addEventListener('click', () => switchTab('3d'));
  const tabNest = el('button', `btn small${midTab === 'nest' ? ' active' : ''}`, '排样') as HTMLButtonElement;
  tabNest.addEventListener('click', () => switchTab('nest'));
  const tabHoles = el('button', `btn small${midTab === 'holes' ? ' active' : ''}`, '孔位');
  tabHoles.addEventListener('click', () => switchTab('holes'));
  tabs.append(tab3d, tabNest, tabHoles);
  mid.append(tabs);
  // 3D 观察工具栏（spec §5）：单柜↔整体、隐门、纹向、标准视角
  if (midTab === '3d') {
    const tools = el('div', 'mid-tools segmented', '');
    const scopeCab = el('button', `btn small${midScope === 'cabinet' ? ' active' : ''}`, '单柜');
    scopeCab.addEventListener('click', () => { midScope = 'cabinet'; render(); });
    const scopeAll = el('button', `btn small${midScope === 'all' ? ' active' : ''}`, '整体');
    scopeAll.addEventListener('click', () => { midScope = 'all'; render(); });
    const doorBtn = el('button', `btn small${hideDoors ? ' active' : ''}`, '隐门');
    doorBtn.title = '隐藏/显示门板（只过滤 kind=door）';
    doorBtn.addEventListener('click', () => { hideDoors = !hideDoors; render(); });
    const grainBtn = el('button', `btn small${showGrain ? ' active' : ''}`, '纹向') as HTMLButtonElement;
    grainBtn.title = '纹向箭头：grain=length 沿板长、grain=width 沿板宽画箭头；grain=free 不画';
    grainBtn.disabled = holeInspection;
    grainBtn.addEventListener('click', () => { showGrain = !showGrain; render(); });
    const holeBtn = el('button', `btn small${holeInspection ? ' active' : ''}`, '孔位检查') as HTMLButtonElement;
    holeBtn.title = '柜体半透明显示，按孔型颜色显示孔位与钻向';
    holeBtn.setAttribute('aria-pressed', String(holeInspection));
    holeBtn.addEventListener('click', () => { holeInspection = !holeInspection; selectedHole = null; render(); });
    tools.append(scopeCab, scopeAll, doorBtn, grainBtn, holeBtn);
    const VIEW_LABEL: [StdView, string][] = [['front', '前'], ['top', '顶'], ['left', '左'], ['iso', '等轴']];
    for (const [v, label] of VIEW_LABEL) {
      const b = el('button', 'btn small', label);
      b.addEventListener('click', () => { lastStdView = v; canvas3dHandle?.frame(v); saveViewState(); });
      tools.append(b);
    }
    mid.append(tools);
  }
  // 模型/排样/孔位都保留当前柜名，窄屏切栏后不用回列表辨认。
  const focusedCab = view.cabinets.find(c => c.id === selectedId);
  const focusedModuleName = focusedCab ? moduleName(focusedCab.moduleId) : undefined;
  const focusedName = focusedCab
    ? (focusedModuleName && !focusedCab.id.startsWith(focusedModuleName)
      ? `${focusedModuleName}（${focusedCab.id}）` : focusedCab.id)
    : '未选择柜体';
  const caption = el('div', 'mid-cabinet-caption', '');
  caption.append(el('h2', 'mid-cabinet-title', focusedName));
  const scopeText = midTab === 'nest' ? `全单排样 · ${view.cabinets.length} 柜`
    : midTab === '3d' && midScope === 'all' ? `整体预览 · ${view.cabinets.length} 柜`
      : midTab === 'holes' ? '本柜孔位' : '本柜模型';
  caption.append(el('span', 'mid-cabinet-scope', scopeText));
  mid.append(caption);
  const pane = el('div', 'mid-pane', '');
  mid.append(pane);

  // 右栏：参数表单 + 位姿表单 + 板件清单
  const right = el('aside', 'col right', '');
  const cab = view.cabinets.find(c => c.id === selectedId);
  if (cab) {
    const meta = moduleItems.filter(isMeta).find(m => m.id === (cab.structure?.base.moduleId??cab.moduleId));
    right.append(el('h2', 'col-title', `${cab.id} · ${meta?.name ?? cab.moduleId}`));
    if (meta) right.append(buildForm(meta, cab.params, (k, v) => void setParam(k, v)));
    if (!cab.evalError) right.append(buildInstanceForm(cab));
    const structure=el('button','btn','添加 / 编辑层板、门板、抽屉');structure.addEventListener('click',()=>openStructureEditor());right.append(structure);
    if(cab.structure?.features.length)right.append(el('p','holes-note',`动态部件 ${cab.structure.features.length} 组 · 安装孔待配置`));
    right.append(renderPanels(cab, {
      selectedEntityId,
      selectedPanelKey,
      onSelectPanel: (key, entityId) => choosePanel(key, entityId),
      onContextMenu: request => openPanelMenu(cab.id, request),
    }));
    const boardSettingsHost = el('div', '', '');
    boardSettingsHost.id = 'board-settings';
    right.append(boardSettingsHost);
  } else {
    right.append(el('div', 'empty', '选中左侧柜体后在此填参数'));
  }

  // 窄屏底部切换（宽屏 CSS 隐藏）。一次只看一栏，避免 260+340 的固定栏宽把 3D 挤成 0。
  const nav = el('nav', 'panel-nav', '');
  const PANELS: ['left' | 'mid' | 'right', string][] = [['left', '柜体'], ['mid', '模型'], ['right', '参数']];
  for (const [key, label] of PANELS) {
    const b = el('button', `btn${mobilePanel === key ? ' active' : ''}`, label) as HTMLButtonElement;
    b.dataset.panelBtn = key;
    b.addEventListener('click', () => {
      if (mobilePanel === key) return;
      mobilePanel = key;
      actionsOpen = false;
      render();
    });
    nav.append(b);
  }

  // 先挂到 document 再渲染中栏页签：3D 渲染器与排样 canvas 才能拿到真实容器尺寸
  app.append(bar, left, mid, right, nav);
  refreshPanelSettings();
  renderMid(pane);
  saveViewState();
}

// 供 T7（3D 画布）/ T8（排样视图）挂载：拿到最新视图整体重渲染
export function rerender(v: ViewResult, replaceDocument = false): void {
  if (view && !replaceDocument && v.revision < view.revision) return;
  if (replaceDocument) {
    selectedId = null; selectedEntityId = null; selectedPanelKey = null;
    midTab = '3d'; midScope = 'cabinet'; hideDoors = false; showGrain = false; holeInspection = false;
    mobilePanel = 'left'; holeFace = 'A'; holeShowDims = true; holeShowDepth = false; lastStdView = 'iso';
    lastHoleExport = null; resetNestSnapshot(); syncHash(null);
  }
  selectedHole = null; // revision变化后旧孔坐标不可继续显示
  view = v;
  viewEpoch++;
  render();
}

/** 深链落地：选中柜 + 切到「模型」栏；柜子不在项目里就明说，别让人对着空白页猜。 */
function landDeepLink(): void {
  const missing = applyDeepLink();
  if (!missing && selectedId && !location.hash) syncHash(selectedId);
  render();
  if (missing) banner(`柜体「${missing}」不在当前项目里——请在「柜体」栏选一个`, true);
  else if (deepLinkNotice) banner(deepLinkNotice, true);
}

async function init(): Promise<void> {
  try {
    const [mods, state] = await Promise.all([getModules(), getState()]);
    moduleItems = mods;
    view = state;
  } catch {
    const app = document.querySelector('#app');
    if (app) app.textContent = '本机服务掉线——请确认 dsh-modeler 服务已启动（启动.command）';
    return;
  }
  restoreViewState();
  landDeepLink();
  // 浏览器前进/后退改 hash 也跟随（手机上点返回键时不至于卡在旧柜）
  window.addEventListener('hashchange', landDeepLink);
  // CSS 会切换三栏/单栏；断点跨越时同步重建中栏，避免窄屏释放的 3D 视口在桌面尺寸下仍是空占位。
  if (typeof window.matchMedia === 'function') {
    const narrowQuery = window.matchMedia(NARROW_MQ);
    const onBreakpointChange = () => render();
    if (typeof narrowQuery.addEventListener === 'function') narrowQuery.addEventListener('change', onBreakpointChange);
    else narrowQuery.addListener?.(onBreakpointChange);
  }
  // ⌘Z / ⌘⇧Z（Ctrl 同效）
  document.addEventListener('keydown', e => {
    if (document.querySelector('dialog[open]') || (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]'))) return;
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
    e.preventDefault();
    void run({ action: e.shiftKey ? 'redo' : 'undo' });
  });
}

mountWorkspaceNav();
void init();
