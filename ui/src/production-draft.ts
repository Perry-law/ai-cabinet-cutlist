import { getWorkspaceMeta } from './api';
import type { WorkspaceContext } from '../../core/workspace';
import type { DraftTarget, ProductionRequest } from '../../desktop/production-contract';

export function productionDraftCard(): HTMLElement {
  const section = document.createElement('section'); section.className = 'workspace-card';
  const heading = document.createElement('h2'); heading.textContent = '机床工序草稿 · BAN / NC'; section.append(heading);
  const status = document.createElement('p'); status.className = 'workspace-notice'; status.setAttribute('role', 'status');
  const native = window.dshDesktop?.productionDraft;
  if (!native) {
    status.textContent = '此浏览器没有原生目录选择能力；请使用新版桌面工作台导出BAN/NC草稿。既有CSV/JSON下载仍可使用。';
    section.append(status); return section;
  }
  const note = document.createElement('p'); note.className = 'workspace-notice warning';
  note.textContent = '独立NC仅按当前排样做矩形开料，不含孔槽程序。BAN/联合包需已有板号映射、已核原生纹向和完整加工需求。不会新编订单号或猜纹向。联合标签含对应板号与排样图，扫码仍待现场验证。草稿不是生产放行包。';
  const evidence = document.createElement('p'), actions = document.createElement('div'); actions.className = 'workspace-actions';
  const firstSheetLabel = document.createElement('label'); firstSheetLabel.textContent = '联合标签从第几张开始（留空按 NC 顺序）';
  const firstSheet = document.createElement('input'); firstSheet.type = 'number'; firstSheet.min = '1'; firstSheet.step = '1';
  firstSheetLabel.append(firstSheet);
  let identityId: string | undefined, grainId: string | undefined, operationsId: string | undefined, scope = '', busy = false;
  const buttons: { button: HTMLButtonElement; needs: 'identity' | 'grain' | 'none' }[] = [];
  const display = () => {
    evidence.textContent = `板号映射：${identityId ? '已导入核验' : '待导入'} · 原生纹向：${grainId ? '已导入核验' : '待配置/导入'} · 显式铰杯：${operationsId ? '已核对本单声明' : '未导入'}`;
    for (const { button, needs } of buttons) button.disabled = busy || (needs !== 'none' && !identityId) || (needs === 'grain' && !grainId);
  };
  async function context(): Promise<WorkspaceContext> {
    const meta = await getWorkspaceMeta();
    if (!meta || meta.documentError) throw new Error(meta?.documentError?.message ?? '当前工作区不可读取');
    const next = 'dsh-production-evidence-v1:' + JSON.stringify(meta.context);
    if (next !== scope) {
      scope = next; identityId = grainId = operationsId = undefined;
      try {
        const saved = JSON.parse(sessionStorage.getItem(scope) ?? '{}') as { identityId?: string; grainId?: string; operationsId?: string };
        if (/^[a-f0-9]{64}$/.test(saved.identityId ?? '')) identityId = saved.identityId;
        if (/^[a-f0-9]{64}$/.test(saved.grainId ?? '')) grainId = saved.grainId;
        if (/^[a-f0-9]{64}$/.test(saved.operationsId ?? '')) operationsId = saved.operationsId;
      } catch { /* Invalid UI cache never grants permission to an export. */ }
      display();
    }
    return meta.context;
  }
  async function run(operation: ProductionRequest['operation'], target?: DraftTarget): Promise<void> {
    if (busy) return; busy = true; status.className = 'workspace-notice'; status.textContent = '正在核对当前工作区…'; display();
    try {
      const snapshot = await context();
      if (operation !== 'importIdentity' && !(operation === 'export' && target === 'nc') && !identityId) throw new Error('项目已变化或尚无板号映射，请先导入当前项目的持久化映射');
      if (operation === 'export' && target !== 'nc' && !grainId) throw new Error('BAN需要当前板号映射下已核实的逐板原生纹向声明');
      const start = target === 'both_labels' && firstSheet.value !== '' ? Number(firstSheet.value) : undefined;
      if (start !== undefined && (!Number.isSafeInteger(start) || start <= 0)) throw new Error('标签起始大板需要正整数');
      const request: ProductionRequest = operation === 'importIdentity' ? { operation, context: snapshot }
        : operation === 'export' ? { operation, context: snapshot, target: target!, ...(start !== undefined ? { firstNcSheet: start } : {}), ...(identityId ? { identityId } : {}), ...(grainId ? { grainId } : {}), ...(target !== 'nc' && operationsId ? { operationsId } : {}) }
        : { operation, context: snapshot, identityId: identityId! };
      const result = await native!(request);
      status.textContent = result.message;
      status.className = result.status === 'error' ? 'workspace-notice error' : 'workspace-notice';
      const current = await context();
      if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
        status.textContent = (result.status === 'completed' && operation === 'export' ? '旧版本草稿已完成；' : '') +
          '当前项目已变化，请重新核验声明。' + (result.outputDir ? `旧快照输出：${result.outputDir}` : '');
        return;
      }
      if (result.status === 'completed' && result.evidenceId) {
        if (operation === 'importIdentity') { identityId = result.evidenceId; grainId = operationsId = undefined; }
        if (operation === 'importGrain') grainId = result.evidenceId;
        if (operation === 'importOperations') operationsId = result.evidenceId;
        try { sessionStorage.setItem(scope, JSON.stringify({ identityId, grainId, operationsId })); } catch { /* Worker keeps the trusted copy. */ }
      }
    } catch (error) { status.className = 'workspace-notice error'; status.textContent = error instanceof Error ? error.message : String(error); }
    finally { busy = false; display(); }
  }
  const add = (label: string, needs: 'identity' | 'grain' | 'none', operation: ProductionRequest['operation'], target?: DraftTarget) => {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
    button.addEventListener('click', () => { void run(operation, target); }); buttons.push({ button, needs }); actions.append(button);
  };
  add('① 导入已有板号映射', 'none', 'importIdentity');
  add('② 保存原生纹向待配模板', 'identity', 'grainTemplate');
  add('③ 导入已核原生纹向', 'identity', 'importGrain');
  add('④ 导入本单显式铰杯及人工工序（如有）', 'identity', 'importOperations');
  add('导出 BAN 草稿', 'grain', 'export', 'ban'); add('导出 NC 草稿', 'none', 'export', 'nc');
  add('导出 BAN + NC 草稿', 'grain', 'export', 'both');
  add('导出 BAN + NC + 标签草稿', 'grain', 'export', 'both_labels');
  section.append(note, evidence, firstSheetLabel, actions, status); display();
  void context().catch(error => { status.textContent = '工作区读取失败：' + String(error); });
  return section;
}
