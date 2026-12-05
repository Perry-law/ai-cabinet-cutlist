import { DEFAULT_LABEL_PAPER_ID, type LabelPaperId } from '../../adapter/label-paper';
import type { DesktopBridge, NativeActionResult } from '../../desktop/ipc-contract';
import { getWorkspaceMeta } from './api';
import { sha256Hex } from './sha256';

declare global { interface Window { dshDesktop?: DesktopBridge } }

/** Both pickers return text; the normal import API remains the only state mutation. */
export async function chooseProjectText(): Promise<{ name: string; text: string } | null> {
  if (window.dshDesktop) {
    const result = await window.dshDesktop.chooseProjectFile();
    if (result.status === 'selected') return { name: result.name, text: result.text };
    if (result.status === 'error') throw new Error(result.message);
    return null;
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement('input'); input.type = 'file'; input.accept = '.json,application/json';
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.addEventListener('change', () => {
      const file = input.files?.[0]; if (!file) { resolve(null); return; }
      if (file.size > 32 * 1024 * 1024) { reject(new Error('拆单项目文件超过32MiB上限')); return; }
      const reader = new FileReader();
      reader.addEventListener('error', () => reject(new Error('拆单项目读取失败，请检查文件是否已下载到本机')));
      reader.addEventListener('load', () => resolve({ name: file.name, text: String(reader.result) }));
      reader.readAsText(file);
    }, { once: true });
    input.click();
  });
}

export async function printLabelDocument(html: string, revision: number,
  paperId: LabelPaperId = DEFAULT_LABEL_PAPER_ID): Promise<NativeActionResult | null> {
  if (!window.dshDesktop) {
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    const opened = window.open(url, '_blank');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (!opened) throw new Error('标签打印页被浏览器拦截，请允许打开新标签页后重试');
    return null;
  }
  const meta = await getWorkspaceMeta();
  if (!meta || meta.context.revision !== revision) throw new Error('标签预览已过期，请重新生成');
  if (meta.documentError) throw new Error('当前项目不可打印：' + meta.documentError.message);
  const sourceHash = await sha256Hex(html);
  return window.dshDesktop.printLabels({ kind: 'dsh-label-print-v1', paperId, html, sourceHash,
    pageCount: [...html.matchAll(/<section class="label-page"/g)].length, context: meta.context });
}
