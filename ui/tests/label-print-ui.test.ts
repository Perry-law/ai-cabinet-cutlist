// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Task 4 行为测试：真实跑 main.ts 的点击路径（mock api/canvas3d/nestview + crypto.subtle）。
// 钉死语义（spec §2.2/§2.3）：核对失败 throw → banner，不降级出裸标签；
// machineCode 一期恒 null（内部核对标签，不画假 Code128）；整单走 Blob URL 新标签页，不 window.print()。

const CSV = 'id,material,qty\nC1/door,三聚氰胺板,1\n';
const HASH = createHash('sha256').update(CSV).digest('hex');

let current: any;
const sent: Record<string, unknown>[] = [];
const nestHarness = vi.hoisted(() => ({ snap: { result: null as any, revision: null as number | null, settings: null as any } }));
const canvasHarness = vi.hoisted(() => ({ options: null as any }));

const panelState = (over: Record<string, unknown> = {}) => ({
  panelId: 'door', panelKey: 'C1/door', name: '门板', qty: 1,
  length: 400, width: 300, thickness: 18, material: '三聚氰胺板', grain: 'length',
  edges: { F: 1, B: 1, L: 1, R: 1 }, explicitPose: null,
  settings: {
    edgeband: { template: { F: 1, B: 1, L: 1, R: 1 }, effective: { F: 1, B: 1, L: 1, R: 1 }, source: 'template' },
    machiningFace: { value: undefined, source: 'unset' }, visibleFace: { value: undefined, source: 'unset' },
  },
  ...over,
});
const moduleMeta = { id: 'cab', name: '测试柜', version: 1, moduleHash: '0123456789ab', doc: '测试',
  params: { W: { label: '柜体宽度', default: 200, min: 100, max: 1000 } }, globals: {} };
const board2D = (over: Record<string, unknown> = {}) => ({ boardId: 'C1/door', name: '门板', material: '三聚氰胺板', L: 400, W: 300, T: 18,
  faceEvidence: 'unverified', faceWorldNormals: { A: [0, 0, 1], B: [0, 0, -1] },
  faceSemantics: { assemblyOutsideFace: null, textureFrontFace: null, machineFirstFace: null },
  outline: { source: 'default-rect', rings: [{ ringId: 'R0', kind: 'outer', segments: [
    { segmentId: 'S0', type: 'line', from: [0, 0], to: [300, 0] },
    { segmentId: 'S1', type: 'line', from: [300, 0], to: [300, 400] },
    { segmentId: 'S2', type: 'line', from: [300, 400], to: [0, 400] },
    { segmentId: 'S3', type: 'line', from: [0, 400], to: [0, 0] }] }] },
  holes: [], edgebandBySegment: { S0: 1, S1: 1, S2: 1, S3: 1 }, grainDirection: null, ...over });
// 含 # 的 panelKey（qty=1 → srcId 原样 = panelKey）：旧拆#前缀反推会把它的标签数据拿成 C1/door
const shelfPanel = () => panelState({ panelId: 'door#x', panelKey: 'C1/door#x', name: '层板', length: 600, width: 500 });
const shelfBoard = () => board2D({ boardId: 'C1/door#x', name: '层板', L: 600, W: 500 });
function cabinet() {
  return { id: 'C1', moduleId: 'cab', moduleVersion: 1, moduleHash: '0123456789ab', params: { W: 200 },
    instance: { x: 0, y: 0, z: 0, rotY: 0 }, panels: [panelState(), shelfPanel()],
    entities: [{ entityId: 'C1/door', panelId: 'door', located: true, center: [0, 0, 0], size3d: [18, 400, 300],
      faceAxes: { w: [1, 0, 0], l: [0, 1, 0], t: [0, 0, 1] } },
      { entityId: 'C1/door#x', panelId: 'door#x', located: true, center: [0, 0, 0], size3d: [18, 600, 500],
        faceAxes: { w: [1, 0, 0], l: [0, 1, 0], t: [0, 0, 1] } }],
    locatedCount: 2, totalCount: 2, holeInfo: null, boards2D: [board2D(), shelfBoard()] };
}
function state() { return { ok: true, revision: current.revision, canUndo: true, canRedo: false,
  globals: { BH: 18 }, edgebandThick: 1, edgebandFollow: 1,
  nestSettings: structuredClone(current.nestSettings), rulesLib: null, cabinets: [cabinet()],
  defaultMachiningFace: undefined } as const; }
const makeNest = (rev: number) => ({ nestFormat: 2, basis: 'cut-size', projectRevision: rev,
  cutlistHash: HASH, moduleDeps: { cab: { version: 1, hash: '0123456789ab' } },
  sheet: { L: 2440, W: 1220 },
  params: { partGap: 7, stockTrim: 3, seed: 42, cutterDiameter: 6 },
  groups: [{ material: '三聚氰胺板', thickness: 18, sheetCount: 1, utilization: 0.05,
    sheets: [{ index: 0, placements: [{ srcId: 'C1/door', panelId: 'C1/door', cabinetId: 'C1', name: '门板',
        x: 0, y: 0, w: 398, h: 298, rotated: false, grain: 'length' },
      { srcId: 'C1/door#x', panelId: 'C1/door#x', cabinetId: 'C1', name: '层板',
        x: 500, y: 0, w: 598, h: 498, rotated: false, grain: 'length' }] }] }] });

vi.mock('../src/api', () => ({
  getModules: async () => [moduleMeta],
  getState: async () => state(),
  getWorkspaceContextSnapshot: () => ({ workspaceId: '00000000-0000-4000-8000-000000000001', epoch: 0, revision: current.revision }),
  checkWorkspaceHoleReview: async () => ({ format: 1, status: 'completed', issues: [], checks: [], notChecked: [], snapshot: { context: null } }),
  send: async (command: Record<string, unknown>) => {
    sent.push(command);
    if (command.action === 'export_cutlist')
      return { ...state(), revision: current.exportRevision ?? current.revision, payload: { csv: current.csv, project: '{}' } };
    current.revision++;
    return state();
  },
  nest: async () => current.nest,
  listProjects: async () => [], saveProject: async () => {}, openProject: async () => state(),
}));
vi.mock('../src/canvas3d', () => ({ mountCanvas: (_pane: HTMLElement, options: any) => {
  canvasHarness.options = options;
  return { update: vi.fn(), setOptions: vi.fn(), setSelected: vi.fn(), frame: vi.fn(), dispose: vi.fn() };
} }));
vi.mock('../src/nestview', () => ({
  mountNestView: () => ({ show: vi.fn(), syncSettings: vi.fn() }),
  getNestSnapshot: () => nestHarness.snap,
  resetNestSnapshot: vi.fn(),
  latestRevision: (a: number, s: any) => Math.max(a, s?.revision ?? a),
}));

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('waitFor timeout');
}
function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text);
  if (!found) throw new Error(`missing button ${text}`); return found;
}
// 菜单/按钮名候选：工作树有 GPT/Luna 未提交的菜单重排（孔位/五金/生产输出/孔位核对页），
// HEAD 还是旧名（视图/输出/孔位核对）。按候选命中任一即可；
// TODO：GPT/Luna 菜单重排落地后收敛为单名。
function buttonAny(...texts: string[]): HTMLButtonElement {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
  for (const text of texts) {
    const found = buttons.find(b => b.textContent === text);
    if (found) return found;
  }
  throw new Error(`missing button ${texts.join('/')}`);
}
const bannerText = () => document.querySelector('#banner')?.textContent ?? '';

async function boot(): Promise<void> {
  await import('../src/main');
  await waitFor(() => Boolean(document.querySelector('.operator-menus')));
}
async function openHolesTab(): Promise<void> {
  (document.querySelector('.cabinet-card .cabinet-name') as HTMLElement).click();
  // [所在菜单名, 入口按钮名] 候选对：HEAD=视图/孔位核对，工作树=孔位/五金/孔位核对页
  const entries: [string, string][] = [['孔位/五金', '孔位核对页'], ['视图', '孔位核对']];
  for (const [menuLabel, buttonLabel] of entries) {
    const menu = [...document.querySelectorAll<HTMLDetailsElement>('.operator-menu')]
      .find(d => d.querySelector('summary')?.textContent === menuLabel);
    const entry = menu
      ? [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === buttonLabel)
      : undefined;
    if (!menu || !entry) continue;
    menu.open = true;
    entry.click();
    await waitFor(() => Boolean(document.querySelector('.holes-view')));
    return;
  }
  throw new Error('找不到孔位核对页入口（菜单候选均未命中）');
}

beforeEach(() => {
  vi.resetModules(); sent.length = 0;
  canvasHarness.options = null;
  current = { revision: 3, csv: CSV, nest: makeNest(3),
    nestSettings: { partGap: 7, cutterDiameter: 6, stockTrim: 3, sheetL: 2440, sheetW: 1220, seed: 42,
      edgeTrim: { F: 0, B: 0, L: 0, R: 0 } } };
  nestHarness.snap = { result: current.nest, revision: current.revision, settings: null };
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:mock-label-url') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.spyOn(window, 'print').mockReturnValue(undefined);
  localStorage.clear();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value() { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(value = '') { this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new Event('close')); } });
  document.body.innerHTML = '<div id="app"></div>';
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('打孔标签按钮（单张，spec §2.2/§2.3）', () => {
  it('无排样快照 → banner 含「没有排样结果」，DOM 不新增 .holes-label', async () => {
    nestHarness.snap.result = null;
    await boot();
    await openHolesTab();
    button('打孔标签').click();
    await waitFor(() => bannerText().includes('没有排样结果'));
    expect(document.querySelector('.holes-label')).toBeNull();
  });

  it('排样 revision 过期 → banner 含两个 revision 号，不出标签', async () => {
    current.nest.projectRevision = 2;   // 当前项目 r3
    await boot();
    await openHolesTab();
    button('打孔标签').click();
    await waitFor(() => bannerText().includes('r2') && bannerText().includes('r3'));
    expect(document.querySelector('.holes-label')).toBeNull();
  });

  it('合法快照 + revision 一致 → 页面出现 .holes-label：内部核对、完整 boardId 不截断', async () => {
    await boot();
    await openHolesTab();
    button('打孔标签').click();
    await waitFor(() => Boolean(document.querySelector('.holes-label svg')));
    const svg = document.querySelector('.holes-label svg')!;
    expect(svg.querySelector('[data-kind="internal-check"]')).not.toBeNull();
    // spec §2.2：完整实例 ID 原样保留——旧实现的 replace(/^.*\//,'') 会把 C1/door 截成 door
    expect(svg.textContent).toContain('C1/door');
    expect(svg.querySelector('[data-kind="code128"]')).toBeNull();
    expect(sent).toContainEqual({ action: 'export_cutlist' });
  });

  it('旧版 60×40 设置升级后以 80×50 预览和打印，普通 HTTP 无 subtle 也可生成', async () => {
    vi.stubGlobal('crypto', {});
    localStorage.setItem('dsh.label.paper', '60x40');
    await boot(); await openHolesTab();
    button('打孔标签').click();
    await waitFor(() => Boolean(document.querySelector('.holes-label svg')));
    expect(window.open).not.toHaveBeenCalled();
    expect(document.querySelector('.holes-label svg')?.getAttribute('width')).toBe('80mm');
    button('打印此标签').click();
    expect(window.open).toHaveBeenCalledWith('blob:mock-label-url', '_blank');
    const blob = (URL.createObjectURL as any).mock.calls[0][0] as Blob;
    const html = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject; reader.readAsText(blob);
    });
    expect(html).toContain('@page{size:80mm 50mm;margin:0}');
    expect((html.match(/<section class="label-page"/g) ?? []).length).toBe(1);
    expect(html).toContain('<title>C1/door</title>');
    expect(html).not.toContain('<title>C1/door#x</title>');
    expect(window.print).not.toHaveBeenCalled();
  });

  it('服务端导出revision已推进时拒绝使用旧页面与排样', async () => {
    await boot(); await openHolesTab(); current.exportRevision = 4;
    button('打孔标签').click();
    await waitFor(() => bannerText().includes('生成期间项目已更新'));
    expect(document.querySelector('.holes-label')).toBeNull();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('哈希计算期间撤销/改项目，不能混用新视图打印旧排样', async () => {
    let release!: (value: ArrayBuffer) => void;
    const digest = vi.fn(() => new Promise<ArrayBuffer>(resolve => { release = resolve; }));
    vi.stubGlobal('crypto', { subtle: { digest } });
    await boot(); await openHolesTab(); button('打孔标签').click();
    await waitFor(() => digest.mock.calls.length === 1);
    button('↩ 撤销').click();
    await waitFor(() => sent.some(c => c.action === 'undo'));
    release(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(CSV)) as ArrayBuffer);
    await waitFor(() => bannerText().includes('生成期间项目已更新'));
    expect(document.querySelector('.holes-label')).toBeNull();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('placement.panelId 精确匹配：含 # 的 panelKey（C1/door#x）不被 C1/door 前缀吞掉', async () => {
    await boot();
    await openHolesTab();
    const select = document.querySelector('select[data-holes="board"]') as HTMLSelectElement;
    select.value = 'C1/door#x';
    select.dispatchEvent(new Event('change'));   // 选中层板后再出标签
    button('打孔标签').click();
    await waitFor(() => Boolean(document.querySelector('.holes-label svg')));
    const svg = document.querySelector('.holes-label svg')!;
    expect(svg.textContent).toContain('C1/door#x'); // 完整实例 ID 原样
    expect(svg.textContent).toContain('层板');     // 旧拆#前缀反推会拿成「门板」
    expect(svg.textContent).toContain('600×500×18'); // 文字=成品（层板 600×500），不是门板的 400*300 *18
  });
});

describe('生产输出菜单「打印整单标签」', () => {
  async function clickPrintAll(): Promise<void> {
    // HEAD=输出，工作树=生产输出（GPT/Luna 菜单重排未提交）；收敛 TODO 见 buttonAny 注释
    const menu = [...document.querySelectorAll<HTMLDetailsElement>('.operator-menu')]
      .find(d => ['生产输出', '输出'].includes(d.querySelector('summary')?.textContent ?? ''))!;
    menu.open = true;
    button('打印整单标签').click();
  }

  it('核对通过 → window.open 收到 blob: URL；不 window.print()', async () => {
    await boot();
    await clickPrintAll();
    await waitFor(() => (window.open as any).mock.calls.length > 0);
    expect((window.open as any).mock.calls[0][0]).toMatch(/^blob:/);
    expect((window.open as any).mock.calls[0][1]).toBe('_blank');
    expect(window.print).not.toHaveBeenCalled();
  });

  it('料单被篡改（cutlistHash 不符）→ verify 拒绝：banner 含 cutlistHash，window.open 未调', async () => {
    await boot();
    current.csv = 'id,material,qty\nC1/door,三聚氰胺板,2\n';   // 与排样时的 HASH 不符
    await clickPrintAll();
    await waitFor(() => bannerText().includes('cutlistHash'));
    expect((window.open as any).mock.calls.length).toBe(0);
    expect(document.querySelector('.holes-label')).toBeNull();
  });
});

describe('设置对话框「标签」分类（客户端设置，不进项目状态）', () => {
  it('无效纸型回退 80×50，手动选 60×40 时只保存到客户端', async () => {
    localStorage.setItem('dsh.label.paper.v2', 'A4');
    await boot();
    const settingsMenu = [...document.querySelectorAll<HTMLDetailsElement>('.operator-menu')]
      .find(d => d.querySelector('summary')?.textContent === '设置')!;
    settingsMenu.open = true;
    button('项目设置…').click();
    const dialog = document.querySelector<HTMLDialogElement>('dialog.operator-dialog[open]')!;
    button('标签').click();
    const hint = dialog.querySelector('.settings-label-hint')!;
    expect(hint.textContent).toContain('A4');
    expect(hint.textContent).toContain('80×50');
    const select = dialog.querySelector<HTMLSelectElement>('[data-setting="labelPaper"]')!;
    expect(select.value).toBe('80x50');
    select.value = '60x40';
    // 局域网地址 hint（一期只持久化，二期 QR 才消费）
    expect(dialog.textContent).toContain('手机扫码需填本机局域网地址');
    button('应用标签设置').click();
    expect(localStorage.getItem('dsh.label.paper.v2')).toBe('60x40');
    expect(sent).toEqual([]);   // 客户端设置：零命令 → revision/指纹天然不变
    expect(document.querySelector('dialog.operator-dialog')).toBeNull();
  });
});
