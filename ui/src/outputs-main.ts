import './workspace-pages.css';
import { checkWorkspacePreflight, getWorkspaceCoverage, getWorkspaceContextSnapshot, getWorkspaceMeta, send, type WorkspacePreflightResult } from './api';
import type { CoverageReport, CoverageTarget } from '../../adapter/production-coverage';
import type { PreflightIssue, PreflightTarget } from '../../core/preflight';
import type { ViewResult } from '../../core/view';
import { mountWorkspaceNav } from './workspace-nav';
import { productionDraftCard } from './production-draft';

mountWorkspaceNav();
const root = document.querySelector<HTMLElement>('#outputs-app')!;
const page = document.createElement('section'); page.className = 'workspace-page';
const title = document.createElement('h1'); title.textContent = '检查与输出';
const lead = document.createElement('p'); lead.className = 'lead'; lead.textContent = '检查当前拆单后，使用已有的同一套出口生成料单、拆单项目或孔位数据。';
const status = document.createElement('p'); status.className = 'workspace-notice'; status.setAttribute('role', 'status');

const statusLabel: Record<string, string> = {
  pass: '通过', fail: '未通过', notApplicable: '不适用', notChecked: '未检查', blocked: '被阻断',
};
const targetNames: Record<PreflightTarget, string> = {
  cutlist: '料单', nest: '排样', holes: '孔位', ban: 'BAN', nc: 'NC', full: '整单',
};
const targets = Object.keys(targetNames) as PreflightTarget[];

function card(headingText: string): { section: HTMLElement; body: HTMLElement } {
  const section = document.createElement('section'); section.className = 'workspace-card';
  const heading = document.createElement('h2'); heading.textContent = headingText;
  const body = document.createElement('div'); section.append(heading, body); return { section, body };
}
function actionButton(text: string, action: () => void | Promise<void>, primary = false): HTMLButtonElement {
  const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
  if (primary) button.className = 'primary'; button.addEventListener('click', () => { void action(); }); return button;
}
function textNode(tag: 'p' | 'strong' | 'small' | 'span', text: string, className?: string): HTMLElement {
  const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node;
}
function statusOf(result: WorkspacePreflightResult): { label: string; className: string } {
  if (result.freshness === 'stale') return { label: '排样已过期，请重新排样', className: 'error' };
  if (result.freshness === 'missing') return { label: '缺少当前项目版本的排样结果', className: 'error' };
  const checks = result.report.checks.map(item => item.status);
  if (!result.report.ok) return { label: checks.includes('blocked') ? '检查未完成：有项目被阻断' : '检查未通过', className: 'error' };
  if (checks.some(value => value === 'blocked' || value === 'notChecked'))
    return { label: '部分检查未完成；不能据此放行生产', className: 'warning' };
  return { label: '本次检查通过；仍须按对应出口规则核对', className: '' };
}
function focusHref(issue: PreflightIssue): string | null {
  const cabinetId = issue.objectId?.cabinetId;
  if (!cabinetId) return null;
  const query = new URLSearchParams({ focusCabinet: cabinetId });
  const boardId = issue.objectId?.boardId;
  if (boardId) query.set('focusBoard', boardId);
  return `/index.html?${query.toString()}#/cab/${encodeURIComponent(cabinetId)}`;
}
async function assertCurrentRevision(revision: number): Promise<void> {
  const requested = getWorkspaceContextSnapshot();
  const active = await getWorkspaceMeta();
  if (!active) return;
  if (active.context.revision !== revision || (requested &&
    (active.context.workspaceId !== requested.workspaceId || active.context.epoch !== requested.epoch)))
    throw new Error('检查或输出期间拆单项目已变化，请重新执行');
}
function renderReport(host: HTMLElement, result: WorkspacePreflightResult): void {
  host.replaceChildren();
  const summary = statusOf(result);
  const banner = textNode('p', `${targetNames[result.report.target]} · revision ${result.report.snapshot.revision} · ${summary.label}`, `workspace-notice ${summary.className}`);
  host.append(banner);
  if (result.freshness === 'current' && (result.report.target === 'nc' || result.report.target === 'full'))
    host.append(textNode('small', '排样结果与当前 revision 一致；此页只检查，不生成 NC 文件。'));

  const checks = document.createElement('div'); checks.className = 'workspace-check-list';
  for (const item of result.report.checks) {
    const row = document.createElement('div'); row.className = 'workspace-check-row';
    row.append(textNode('span', item.id), textNode('strong', statusLabel[item.status] ?? item.status, `check-${item.status}`));
    checks.append(row);
  }
  host.append(checks);
  for (const [heading, items] of [['错误', result.report.errors], ['提醒', result.report.warnings]] as const) {
    if (!items.length) continue;
    const list = document.createElement('section'); list.className = heading === '错误' ? 'workspace-issues error' : 'workspace-issues';
    list.append(textNode('strong', heading));
    const ul = document.createElement('ul');
    for (const issue of items) {
      const li = document.createElement('li'); li.append(document.createTextNode(`${issue.code}：${issue.message} `));
      const href = focusHref(issue);
      if (href) { const link = document.createElement('a'); link.href = href; link.textContent = '定位柜体/板件'; li.append(link); }
      ul.append(li);
    }
    list.append(ul); host.append(list);
  }
  if (!result.candidateAvailability.banBoards && (result.report.target === 'ban' || result.report.target === 'full'))
    host.append(textNode('p', 'BAN 板件候选未生成：还没有可供本页核对的已确认纹向声明。', 'workspace-notice warning'));
}

function renderCoverage(host: HTMLElement, report: CoverageReport): void {
  host.replaceChildren();
  const ready = report.readiness.draftReady;
  const targetName = { nc: 'NC', ban: 'BAN', both: 'BAN+NC', both_labels: 'BAN+NC+标签' }[report.target];
  host.append(textNode('p', `${targetName} · ${ready ? '工序草稿条件满足（不是生产放行）' : '工序草稿条件未满足'}`,
    `workspace-notice ${ready ? 'warning' : 'error'}`));
  host.append(textNode('small', `${report.reportKind} · 需求未知 ${report.readiness.unknowns.length} · 未检查 ${report.readiness.notChecked.length} · released:false`));
  for (const [heading, issues] of [['阻断', report.readiness.blockers], ['需求未知', report.readiness.unknowns],
    ['未检查/现场待办', report.readiness.notChecked]] as const) {
    if (!issues.length) continue;
    const list = document.createElement('ul');
    for (const issue of issues) { const row = document.createElement('li'); row.textContent = `${issue.code}：${issue.message}`; list.append(row); }
    host.append(textNode('strong', heading), list);
  }
  const requirements = document.createElement('div'); requirements.className = 'workspace-check-list';
  for (const requirement of report.requirements) {
    const row = document.createElement('div'); row.className = 'workspace-check-row';
    const scope = requirement.scope.sourceBoardId ?? requirement.scope.cabinetId ?? '整单';
    row.append(textNode('span', `${scope} · ${requirement.kind}`),
      textNode('small', `需求:${requirement.requirement.status} · 能力:${requirement.capability.status} · 执行:${requirement.execution.status}`));
    requirements.append(row);
  }
  host.append(requirements);
}

async function downloadOutput(action: 'export_cutlist' | 'export_holes'): Promise<void> {
  status.textContent = '正在按当前项目生成并复核…'; status.className = 'workspace-notice';
  try {
    const response = await send({ action });
    if ('error' in response) {
      status.textContent = `${response.error.code}：${response.error.message}`;
      status.className = 'workspace-notice error'; return;
    }
    const payload = (response as ViewResult & { payload?: { csv?: unknown; json?: unknown; project?: unknown } }).payload;
    if (typeof payload?.csv !== 'string') throw new Error('服务端未返回CSV，未生成下载');
    await assertCurrentRevision(response.revision);
    const download = (name: string, contents: string, type: string): void => {
      const url = URL.createObjectURL(new Blob([contents], { type }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = name;
      document.body.append(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 0);
    };
    if (action === 'export_cutlist') {
      if (typeof payload.project !== 'string') throw new Error('缺少拆单项目JSON，未生成部分下载');
      download('料单.csv', payload.csv, 'text/csv;charset=utf-8');
      download('拆单项目.json', payload.project, 'application/json;charset=utf-8');
      status.textContent = '料单 CSV 与拆单项目 JSON 已按当前服务端状态生成。';
    } else {
      if (typeof payload.json !== 'string') throw new Error('缺少孔位manifest，未生成部分下载');
      download('孔位.csv', payload.csv, 'text/csv;charset=utf-8');
      download('孔位.manifest.json', payload.json, 'application/json;charset=utf-8');
      status.textContent = '孔位 CSV 与 manifest 已按当前规则生成。';
    }
    status.className = 'workspace-notice';
  } catch (error) {
    status.textContent = '输出失败：' + (error instanceof Error ? error.message : String(error));
    status.className = 'workspace-notice error';
  }
}

const projectCard = card('当前工作区');
const projectName = textNode('p', '正在读取项目状态…');
const projectNotice = textNode('p', window.dshDesktop?.productionDraft
  ? '桌面模式可选择原生目录导出BAN/NC工序草稿。真实热敏/设备识别与订单发布另行验收。'
  : '此入口提供CSV/JSON下载；原生BAN/NC目录输出需新版桌面工作台。', 'workspace-notice');
projectCard.body.append(projectName, projectNotice); page.append(title, lead, status, projectCard.section);

const preflightCard = card('出单前检查');
const controls = document.createElement('div'); controls.className = 'workspace-actions';
const targetSelect = document.createElement('select'); targetSelect.setAttribute('aria-label', '检查目标');
for (const target of targets) { const option = document.createElement('option'); option.value = target; option.textContent = targetNames[target]; targetSelect.append(option); }
const runButton = actionButton('检查当前项目', async () => {
  runButton.disabled = true; reportHost.textContent = '正在检查当前服务端快照…';
  try {
    const result = await checkWorkspacePreflight(targetSelect.value as PreflightTarget);
    await assertCurrentRevision(result.report.snapshot.revision);
    renderReport(reportHost, result);
  }
  catch (error) { reportHost.textContent = '检查失败：' + (error instanceof Error ? error.message : String(error)); }
  finally { runButton.disabled = false; }
}, true);
controls.append(targetSelect, runButton);
const reportHost = document.createElement('div'); reportHost.className = 'workspace-report';
const preflightNote = textNode('p', '检查按当前项目 revision 执行；BAN/NC/整单会显示缺少或过期的真实候选。任何“未检查 / 被阻断 / 已过期”都不能视为通过。', 'workspace-notice');
preflightCard.body.append(controls, preflightNote, reportHost); page.append(preflightCard.section);

const coverageCard = card('整单需求与加工覆盖');
const coverageControls = document.createElement('div'); coverageControls.className = 'workspace-actions';
const coverageTarget = document.createElement('select'); coverageTarget.setAttribute('aria-label', '覆盖目标');
for (const [value, label] of [['nc', 'NC-only'], ['ban', 'BAN'], ['both', 'BAN+NC'], ['both_labels', 'BAN+NC+标签']] as const) {
  const option = document.createElement('option'); option.value = value; option.textContent = label; coverageTarget.append(option);
}
const coverageHost = document.createElement('div'); coverageHost.className = 'coverage-report';
const coverageButton = actionButton('生成覆盖报告', async () => {
  coverageButton.disabled = true; coverageHost.textContent = '正在按当前项目核对需求与产物…';
  try {
    const report = await getWorkspaceCoverage(coverageTarget.value as CoverageTarget);
    await assertCurrentRevision(report.context.revision);
    renderCoverage(coverageHost, report);
  } catch (error) { coverageHost.textContent = '覆盖报告失败：' + (error instanceof Error ? error.message : String(error)); }
  finally { coverageButton.disabled = false; }
});
coverageControls.append(coverageTarget, coverageButton);
coverageCard.body.append(coverageControls,
  textNode('p', '无声明不等于不需要；报告分别显示需求、能力、执行、检查和现场证据。工序草稿条件满足也不等于生产放行。', 'workspace-notice'), coverageHost);
page.append(coverageCard.section);

const outputsCard = card('现有可用输出');
const outputActions = document.createElement('div'); outputActions.className = 'workspace-actions';
outputActions.append(actionButton('生成料单 CSV + 拆单项目 JSON', () => downloadOutput('export_cutlist'), true));
outputActions.append(actionButton('生成孔位 CSV + manifest', () => downloadOutput('export_holes')));
const labelsLink = document.createElement('a'); labelsLink.href = '/index.html'; labelsLink.className = 'workspace-output-link'; labelsLink.textContent = '到建模页使用已有标签打印入口';
outputsCard.body.append(outputActions, labelsLink); page.append(outputsCard.section);
page.append(productionDraftCard());

const unavailableCard = card('暂不可由本页生成');
unavailableCard.body.append(textNode('p', '订单发布、出厂归档、设备识别和现场试装未由此页完成。未配孔槽、过期排样及不支持的轮廓不能靠导出草稿绕过。', 'workspace-notice warning'));
page.append(unavailableCard.section); root.append(page);

void getWorkspaceMeta().then(meta => {
  projectName.textContent = meta
    ? `${meta.displayName} · revision ${meta.context.revision} · ${meta.dirty ? '有未保存修改' : '当前内容与上次保存一致'}`
    : '当前服务没有工作区状态接口。';
}).catch(error => { projectName.textContent = '状态读取失败：' + (error instanceof Error ? error.message : String(error)); });
