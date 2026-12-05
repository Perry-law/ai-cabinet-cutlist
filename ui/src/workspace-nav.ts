import './workspace-nav.css';
import { cuttingProjectName } from '../../core/project-file-name';
import { getWorkspaceMeta, saveProject } from './api';
import { askText } from './input-dialog';
import './desktop-bridge';

const pages = [
  { href: '/home.html', label: '项目首页', id: 'home' },
  { href: '/index.html', label: '建模拆单', id: 'model' },
  { href: '/import.html', label: '设计核对', id: 'import' },
  { href: '/outputs.html', label: '检查与输出', id: 'outputs' },
] as const;

export function mountWorkspaceNav(): () => void {
  document.documentElement.style.setProperty('--dsh-nav-height', '54px');
  const bar = document.createElement('header'); bar.className = 'dsh-workspace-nav';
  const brand = document.createElement('a'); brand.className = 'dsh-nav-brand'; brand.href = '/home.html';
  brand.textContent = 'DSH · 拆单工作台';
  const links = document.createElement('nav'); links.className = 'dsh-nav-links'; links.setAttribute('aria-label', '工作区导航');
  const pathname = location.pathname;
  const activeId = pathname.endsWith('home.html') ? 'home' : pathname.endsWith('import.html') ? 'import'
    : pathname.endsWith('outputs.html') ? 'outputs' : 'model';
  for (const page of pages) {
    const link = document.createElement('a'); link.href = page.href; link.textContent = page.label;
    link.className = page.id === activeId ? 'active' : '';
    if (page.id === activeId) link.setAttribute('aria-current', 'page');
    links.append(link);
  }
  const status = document.createElement('div'); status.className = 'dsh-nav-status'; status.setAttribute('role', 'status');
  const save = document.createElement('button'); save.type = 'button'; save.className = 'dsh-nav-save'; save.textContent = '保存';
  bar.append(brand, links, status, save); document.body.prepend(bar);

  let alive = true;
  let saveFailure: string | null = null;
  const refresh = async (): Promise<void> => {
    try {
      const meta = await getWorkspaceMeta();
      if (!alive) return;
      if (!meta) { status.textContent = '旧服务模式'; save.hidden = true; return; }
      if (!meta.dirty) saveFailure = null;
      save.hidden = false;
      const recovery = meta.recoveryState === 'writing' ? ' · 正在自动恢复'
        : meta.recoveryState === 'saved' ? ' · 自动恢复于 ' + (meta.recoveryAt ? new Date(meta.recoveryAt).toLocaleTimeString() : '刚刚')
          : meta.recoveryState === 'failed' ? ' · 恢复失败：' + (meta.recoveryError ?? '请立即手动保存')
            : '';
      status.textContent = meta.displayName + (meta.dirty ? ' · 有未保存修改' : ' · 已保存') + recovery
        + (saveFailure ? ' · 手动保存失败：' + saveFailure : '');
      status.classList.toggle('dirty', meta.dirty);
      status.classList.toggle('error', meta.recoveryState === 'failed' || saveFailure !== null);
    } catch (error) {
      if (alive) { status.textContent = error instanceof Error ? error.message : '工作区状态读取失败'; status.classList.add('error'); }
    }
  };
  const saveCurrent = async (): Promise<void> => {
    try {
      const meta = await getWorkspaceMeta();
      if (!meta) return;
      const savedName = meta.savedBasename?.replace(/\.json$/i, '');
      const entered = savedName || await askText('拆单项目名称', '', '保存为本机拆单项目文件名');
      if (!entered?.trim()) return;
      const name = savedName ? entered : cuttingProjectName(entered.trim());
      const result = await saveProject(name);
      saveFailure = null;
      status.textContent = result.catalogPending ? '已保存 ' + name + '，项目目录索引待恢复' : name + '.json 已保存';
      status.classList.toggle('error', result.catalogPending);
      await refresh();
    } catch (error) {
      saveFailure = error instanceof Error ? error.message : String(error);
      status.textContent = '保存失败：' + saveFailure;
      status.classList.add('error');
    }
  };
  save.addEventListener('click', () => void saveCurrent());
  const nativeNotice = document.createElement('div'); nativeNotice.setAttribute('role', 'status');
  nativeNotice.className = 'dsh-native-notice'; nativeNotice.hidden = true; bar.after(nativeNotice);
  const stopNativeNotice = window.dshDesktop?.onDownloadStatus(result => {
    if (!alive) return;
    nativeNotice.hidden = false; nativeNotice.textContent = result.message;
    nativeNotice.classList.toggle('error', result.status === 'error');
  });
  void refresh();
  const timer = window.setInterval(() => void refresh(), 1800);
  return () => { alive = false; clearInterval(timer); stopNativeNotice?.(); nativeNotice.remove(); bar.remove(); };
}
