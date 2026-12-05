import './workspace-pages.css';
import { cuttingProjectName } from '../../core/project-file-name';
import {
  createWorkspaceProject, discardWorkspaceRecovery, getWorkspaceMeta, importProjectJson,
  listWorkspaceProjects, listWorkspaceRecoveries, openWorkspaceProject, recoverWorkspaceProject,
  saveProject, type ErrResult, type WorkspaceProjectSummary, type WorkspaceRecoverySummary,
} from './api';
import { askChoice, askText } from './input-dialog';
import { mountWorkspaceNav } from './workspace-nav';
import { chooseProjectText } from './desktop-bridge';

mountWorkspaceNav();
const root = document.querySelector<HTMLElement>('#home-app')!;
const page = document.createElement('div'); page.className = 'workspace-page';
const title = document.createElement('h1'); title.textContent = '项目首页';
const lead = document.createElement('p'); lead.className = 'lead'; lead.textContent = '从柜体模块开始拆单，或打开本机项目继续工作。所有项目文件保存在本机。';
const message = document.createElement('p'); message.className = 'workspace-notice'; message.setAttribute('role', 'status');

function button(label: string, action: () => void | Promise<void>, primary = false): HTMLButtonElement {
  const item = document.createElement('button'); item.type = 'button'; item.textContent = label;
  if (primary) item.className = 'primary';
  item.addEventListener('click', () => { void action(); }); return item;
}
function errMessage(result: ErrResult): string { return result.error.message; }
function formatDate(raw: string | null | undefined): string {
  if (!raw) return '时间未知';
  const date = new Date(raw); return Number.isNaN(date.valueOf()) ? '时间未知' : date.toLocaleString();
}

async function switchPolicy(): Promise<'discard' | 'cancel' | null> {
  const meta = await getWorkspaceMeta();
  if (!meta?.dirty) return 'cancel';
  const choice = await askChoice('当前拆单有未保存修改', ['保存并继续', '不保存继续', '取消']);
  if (choice === '不保存继续') return 'discard';
  if (choice !== '保存并继续') return null;
  const existing = meta.savedBasename?.replace(/\.json$/i, '');
  const entered = existing || await askText('先保存当前拆单', '', '项目名 · 自动加“拆单”标识');
  if (!entered) return null;
  try {
    const name = existing ? entered : cuttingProjectName(entered);
    const saved = await saveProject(name);
    if (saved.catalogPending) { message.textContent = '项目文件已保存，但目录索引待恢复；本次切换已取消。'; message.className = 'workspace-notice error'; return null; }
    return 'cancel';
  } catch (error) { message.textContent = '保存失败，已取消切换：' + (error instanceof Error ? error.message : String(error)); message.className = 'workspace-notice error'; return null; }
}

async function startNew(): Promise<void> {
  const policy = await switchPolicy(); if (policy === null) return;
  const result = await createWorkspaceProject(policy);
  if (!result.ok) { message.textContent = errMessage(result); message.className = 'workspace-notice error'; return; }
  location.href = '/index.html';
}

async function openProject(project: WorkspaceProjectSummary): Promise<void> {
  if (!project.fileAvailable) { message.textContent = '项目文件不在原位置：' + project.name; message.className = 'workspace-notice error'; return; }
  const policy = await switchPolicy(); if (policy === null) return;
  const result = await openWorkspaceProject(project.id, policy);
  if (!result.ok) { message.textContent = errMessage(result); message.className = 'workspace-notice error'; return; }
  location.href = '/index.html';
}

async function recover(item: WorkspaceRecoverySummary): Promise<void> {
  if (item.status !== 'ready') return;
  const policy = await switchPolicy(); if (policy === null) return;
  const result = await recoverWorkspaceProject(item.id, policy);
  if (!result.ok) { message.textContent = '恢复失败：' + errMessage(result); message.className = 'workspace-notice error'; return; }
  location.href = '/index.html';
}

async function discardRecovery(item: WorkspaceRecoverySummary): Promise<void> {
  const confirmDrop = await askChoice('放弃这份自动恢复副本？', ['放弃恢复副本', '取消']);
  if (confirmDrop !== '放弃恢复副本') return;
  try { await discardWorkspaceRecovery(item.id); await refresh(); }
  catch (error) { message.textContent = '处理恢复副本失败：' + (error instanceof Error ? error.message : String(error)); message.className = 'workspace-notice error'; }
}

async function importProject(): Promise<void> {
  try {
    const file = await chooseProjectText(); if (!file) return;
    const policy = await switchPolicy(); if (policy === null) return;
      const result = await importProjectJson(file.text, policy);
      if (!result.ok) { message.textContent = '导入失败：' + errMessage(result); message.className = 'workspace-notice error'; return; }
      location.href = '/index.html';
  } catch (error) { message.textContent = '导入失败：' + (error instanceof Error ? error.message : String(error)); message.className = 'workspace-notice error'; }
}

const actions = document.createElement('section'); actions.className = 'workspace-card';
const actionsTitle = document.createElement('h2'); actionsTitle.textContent = '开始拆单';
const actionRow = document.createElement('div'); actionRow.className = 'workspace-actions';
actionRow.append(button('从模块新建', () => startNew(), true), button('打开拆单项目文件', () => void importProject()), button('设计文件核对', () => { location.href = '/import.html'; }));
actions.append(actionsTitle, actionRow);

const recoveryCard = document.createElement('section'); recoveryCard.className = 'workspace-card';
const recoveryTitle = document.createElement('h2'); recoveryTitle.textContent = '自动恢复';
const recoveryList = document.createElement('div'); recoveryList.className = 'workspace-list';
recoveryCard.append(recoveryTitle, recoveryList);

const projectsCard = document.createElement('section'); projectsCard.className = 'workspace-card';
const projectsTitle = document.createElement('h2'); projectsTitle.textContent = '最近拆单项目';
const projectsList = document.createElement('div'); projectsList.className = 'workspace-list';
projectsCard.append(projectsTitle, projectsList);
page.append(title, lead, message, actions, recoveryCard, projectsCard); root.append(page);

async function refresh(): Promise<void> {
  message.textContent = '正在读取本机项目…'; message.className = 'workspace-notice';
  try {
    const [projects, recoveries] = await Promise.all([listWorkspaceProjects(), listWorkspaceRecoveries()]);
    renderProjects(projects); renderRecoveries(recoveries);
    message.textContent = '';
  } catch (error) {
    message.textContent = '读取失败：' + (error instanceof Error ? error.message : String(error));
    message.className = 'workspace-notice error';
  }
}
function renderProjects(projects: WorkspaceProjectSummary[]): void {
  projectsList.replaceChildren();
  if (!projects.length) { const empty = document.createElement('div'); empty.className = 'workspace-empty'; empty.textContent = '还没有保存过拆单项目。选择“从模块新建”开始。'; projectsList.append(empty); return; }
  for (const project of projects) {
    const row = document.createElement('div'); row.className = 'workspace-project-row';
    const copy = document.createElement('div'); copy.className = 'project-copy';
    const name = document.createElement('strong'); name.textContent = project.name;
    const details = document.createElement('small'); details.textContent = formatDate(project.updatedAt) + ' · ' + project.cabinetCount + ' 个柜体';
    if (!project.fileAvailable) { details.textContent += ' · 文件不在原位置'; details.classList.add('missing'); }
    copy.append(name, details);
    row.append(copy, button(project.fileAvailable ? '打开' : '文件缺失', () => openProject(project)));
    projectsList.append(row);
  }
}
function renderRecoveries(items: WorkspaceRecoverySummary[]): void {
  recoveryList.replaceChildren();
  if (!items.length) { const empty = document.createElement('div'); empty.className = 'workspace-empty'; empty.textContent = '没有待处理的自动恢复副本。'; recoveryList.append(empty); return; }
  for (const item of items) {
    const row = document.createElement('div'); row.className = 'workspace-project-row recovery-row';
    const copy = document.createElement('div'); copy.className = 'project-copy';
    const name = document.createElement('strong'); name.textContent = item.displayName ?? '恢复副本不可用';
    const details = document.createElement('small'); details.textContent = formatDate(item.createdAt) + (item.status === 'unavailable' ? ' · ' + (item.reason ?? '无法校验') : ' · 异常退出前自动保存');
    copy.append(name, details);
    const recoverButton = button('恢复副本', () => recover(item)); recoverButton.disabled = item.status !== 'ready';
    row.append(copy, recoverButton, button('放弃', () => discardRecovery(item)));
    recoveryList.append(row);
  }
}
void refresh();
