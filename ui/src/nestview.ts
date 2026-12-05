// 排样视图（spec §6.2 输出 + §4 中栏）：2D Canvas 画大板布局图。
// 坐标基准 = 实际大板左上角原点、x 向右 y 向下（§6.2，Canvas 直接可用）。
// 结构断言友好：show()/syncSettings() 纯 DOM + canvas 2d 调用序列；
// jsdom 等无 2d 后端的环境 getContext 返回 null → 静默跳过绘制，DOM 结构照常。
import {
  send, nest,
  type NestResult, type NestSettings, type ViewResult, type ErrResult,
} from './api';

export interface NestViewHandle {
  show(r: NestResult, currentRevision: number): void;  // 渲染结果；revision 不符盖「已过期」水印
  syncSettings(ns: NestSettings): void;                 // ViewResult.nestSettings → 设置表单回显
}

export interface NestViewOpts {
  // P2：排样视图内部的命令（set_nest_settings）成功后的完整视图交给主视图更新——
  // 否则 main 手里的 view 滞后，撤销按钮等服务端 canUndo 已变仍保持旧禁用状态。
  onView?: (v: ViewResult) => void;
}

const isErr = (r: ViewResult | ErrResult): r is ErrResult => !r.ok;

// 板面画布宽（px）：按容器自适应，jsdom/隐藏容器走缺省
function canvasWidth(el: HTMLElement): number {
  const w = Math.floor(el.clientWidth);
  return w >= 320 ? Math.min(w, 880) : 880;
}

function drawSheet(
  canvas: HTMLCanvasElement, r: NestResult,
  sheet: NestResult['groups'][number]['sheets'][number],
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;  // 无 2d 后端（jsdom）→ 仅 DOM 结构，绘制指令由 mock 上下文断言
  const s = canvas.width / r.sheet.L;
  ctx.fillStyle = '#fdfcf8';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#444';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(0, 0, canvas.width, canvas.height);

  for (const p of sheet.placements) {
    const x = p.x * s, y = p.y * s, w = p.w * s, h = p.h * s;
    ctx.fillStyle = '#dcebf7';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#2a6ea6';
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, w, h);
    // 板件名 + 旋转标记（rotated → ↻）；字高随缩放，最小 9px
    ctx.fillStyle = '#1a3d5c';
    ctx.font = `${Math.max(9, Math.min(13, h * 0.28))}px sans-serif`;
    const label = p.rotated ? `${p.name} ↻` : p.name;
    ctx.fillText(label, x + 3, y + Math.max(11, h * 0.3));
    ctx.fillStyle = '#668';
    ctx.font = '9px sans-serif';
    ctx.fillText(p.srcId, x + 3, y + h - 3);
  }
}

// 模块级快照：main 每次重渲染都会重建排样视图的 DOM，结果/设置/revision 放模块级跨 remount 保留。
// revision 记录快照已知的当前服务端版本（单调不减，由 set_nest_settings 响应 / main 统一视图更新驱动；
// nest 回执只按 max 抬升、绝不回退——R1）。
export interface NestSnapshot {
  result: NestResult | null;
  revision: number | null;      // 快照已知的当前服务端 revision（单调不减）
  settings: NestSettings;
}
const snap: NestSnapshot = {
  result: null, revision: null,
  settings: { partGap: 7, cutterDiameter: 6, stockTrim: 3, sheetL: 2440, sheetW: 1220, seed: 42, edgeTrim: { F: 0, B: 0, L: 0, R: 0 } },
};
export function getNestSnapshot(): NestSnapshot { return snap; }

// revision 真值：渲染层缓存的 view.revision 可能滞后（排样视图内部的命令不经 main 刷新），
// 过期判定必须用 max(视图 revision, 快照 revision)——否则切页签重挂载会用旧 revision
// 回写快照，错误清除「已过期」水印（spec §6.1 / 退出条件 8）。
export function latestRevision(viewRev: number, s: NestSnapshot): number {
  return Math.max(viewRev, s.revision ?? viewRev);
}

// 切换/导入项目时清空（服务端 nestResult 一并重置，spec §8）；测试亦用它隔离用例
export function resetNestSnapshot(): void {
  snap.result = null;
  snap.revision = null;
  snap.settings = { partGap: 7, cutterDiameter: 6, stockTrim: 3, sheetL: 2440, sheetW: 1220, seed: 42, edgeTrim: { F: 0, B: 0, L: 0, R: 0 } };
}

export function mountNestView(el: HTMLElement, opts?: NestViewOpts): NestViewHandle {
  el.classList.add('nest-view');
  let formError = '';
  let busy = false;

  const FIELD_DEFS: [Exclude<keyof NestSettings, 'edgeTrim'>, string][] = [
    ['partGap', '件间距 mm'], ['cutterDiameter', '刀径 mm'], ['stockTrim', '板边留空 mm'],
    ['sheetL', '板长 mm'], ['sheetW', '板宽 mm'], ['seed', '种子 seed'],
  ];

  async function applySettings(partial: Partial<NestSettings>): Promise<void> {
    const r = await send({ action: 'set_nest_settings', ...partial });
    if (isErr(r)) { formError = `${r.error.code}: ${r.error.message}`; render(); return; }
    // 设置是项目状态（§6.1）：入 History、推进 revision → 旧排样结果立即过期
    snap.settings = { ...r.nestSettings };
    snap.revision = r.revision;
    formError = '';
    opts?.onView?.(r);   // P2：完整视图（含 canUndo）交给 main 统一重渲染，撤销按钮即时同步
    render();
  }

  async function rerun(): Promise<void> {
    busy = true; formError = ''; render();
    try {
      const r = await nest({});   // 设置已随项目状态，临时覆盖留空（§6.1）
      if ('error' in r) {
        formError = `排样不可用：${r.error.code} ${r.error.message}`;
      } else {
        snap.result = r;
        // R1：结果 revision 只标识结果自身（排样开始时的项目版本，服务端 F1 快照）。
        // 当前 revision 由统一视图更新（set_nest_settings 响应 / main rerender）驱动、单调不减：
        // 只能取 max，绝不能用旧回执回退——否则过期判断两边同源永远相等，水印消失、导出解禁。
        snap.revision = Math.max(snap.revision ?? r.projectRevision, r.projectRevision);
      }
    } catch {
      formError = '本机服务掉线';
    }
    busy = false;
    render();
  }

  function exportPng(): void {
    const sheets = el.querySelectorAll<HTMLCanvasElement>('.nest-sheet');
    sheets.forEach((c, i) => {
      const a = document.createElement('a');
      a.href = c.toDataURL('image/png');
      a.download = `nest-sheet-${i + 1}.png`;
      a.click();
    });
  }

  function render(): void {
    el.textContent = '';
    const stale = snap.result !== null && snap.result.projectRevision !== snap.revision;

    // 固定标注（spec §6.2：封边毛料扣减轴未裁决，这不是生产放行）
    el.append(Object.assign(document.createElement('div'), {
      className: 'nest-note', textContent: '成品尺寸模拟排样（非生产放行）',
    }));

    // 设置表单：改后失焦（change）发 set_nest_settings；「重新排样」才发 /api/nest
    const form = document.createElement('div');
    form.className = 'nest-settings';
    for (const [key, label] of FIELD_DEFS) {
      const row = document.createElement('label');
      row.className = 'nest-setting-row';
      const input = document.createElement('input');
      input.type = 'number';
      input.step = 'any';
      input.dataset.nest = key;
      input.value = String(snap.settings[key]);
      input.addEventListener('change', () => {
        const v = Number(input.value);
        if (Number.isFinite(v)) void applySettings({ [key]: v });
      });
      row.append(Object.assign(document.createElement('span'), { textContent: label }), input);
      form.append(row);
    }
    const rerunBtn = Object.assign(document.createElement('button'), {
      className: 'btn nest-rerun', textContent: busy ? '排样中…' : '重新排样',
    }) as HTMLButtonElement;
    rerunBtn.disabled = busy;
    rerunBtn.addEventListener('click', () => void rerun());
    const exportBtn = Object.assign(document.createElement('button'), {
      className: 'btn nest-export', textContent: '导出 PNG',
    }) as HTMLButtonElement;
    exportBtn.disabled = stale;   // 过期结果不可导出图
    exportBtn.addEventListener('click', exportPng);
    form.append(rerunBtn, exportBtn);
    if (formError) form.append(Object.assign(document.createElement('div'), {
      className: 'nest-error', textContent: formError,
    }));
    el.append(form);

    // R25 视觉1：过期状态首屏必须可见——参数下方固定醒目横幅（与 PNG 禁用同源的 stale 判定）；
    // 遮罩只轻轻盖结果区，不得盖住本横幅与「重新排样」入口
    if (stale) {
      el.append(Object.assign(document.createElement('div'), {
        className: 'nest-stale-banner', textContent: '已过期，请重新排样',
      }));
    }

    // 结果区
    const body = document.createElement('div');
    body.className = 'nest-body';
    if (snap.result === null) {
      body.append(Object.assign(document.createElement('div'), {
        className: 'empty', textContent: '还没有排样结果——确认参数后点「重新排样」',
      }));
    } else {
      const scaleNote = Object.assign(document.createElement('div'), {
        className: 'nest-meta',
        textContent: `大板 ${snap.result.sheet.L}×${snap.result.sheet.W} · 件间距 ${snap.result.params.partGap} · 刀径 ${snap.result.params.cutterDiameter} · 板边留空 ${snap.result.params.stockTrim} · seed ${snap.result.params.seed} · 排样时项目版本 r${snap.result.projectRevision}`,
      });
      body.append(scaleNote);
      for (const g of snap.result.groups) {
        const box = document.createElement('div');
        box.className = 'nest-group';
        box.append(Object.assign(document.createElement('div'), {
          className: 'nest-group-row',
          textContent: `${g.material} × ${g.thickness}mm — ${g.sheetCount} 张，利用率 ${Math.round(g.utilization * 100)}%`,
        }));
        for (const sh of g.sheets) {
          const canvas = document.createElement('canvas');
          canvas.className = 'nest-sheet';
          canvas.width = canvasWidth(el);
          canvas.height = Math.round((canvas.width * snap.result.sheet.W) / snap.result.sheet.L);
          box.append(canvas);
          drawSheet(canvas, snap.result, sh);
          // 板面图例（DOM 文本）：板件名 + 来源 ID + 旋转标记，canvas 之外留一份可读的清单
          const legend = document.createElement('ul');
          legend.className = 'nest-legend';
          for (const p of sh.placements) {
            legend.append(Object.assign(document.createElement('li'), {
              textContent: `${p.rotated ? '↻ ' : ''}${p.name} · ${p.srcId} · ${Math.round(p.w)}×${Math.round(p.h)}`,
            }));
          }
          box.append(legend);
        }
        body.append(box);
      }
    }
    if (stale) {
      body.append(Object.assign(document.createElement('div'), {
        className: 'nest-stale', textContent: '已过期（参数已改）',
      }));
    }
    el.append(body);
  }

  return {
    show(r, rev) { snap.result = r; snap.revision = rev; render(); },
    syncSettings(ns) { snap.settings = { ...ns }; render(); },
  };
}
