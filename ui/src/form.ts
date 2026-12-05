// 参数表单：从 /api/modules 的参数定义自动生成（spec §4 右栏）。
// 纯 DOM、无框架——状态是服务端 History 的投影，改值失焦发 set_param 后拿响应视图重渲染。

import type { ModulePreview } from '../../core/module-preview';

export interface ParamDef {
  label: string;
  default: number;
  min: number;
  max: number;
}

export interface ModuleMeta {
  id: string;
  name: string;
  version: number;
  moduleHash: string;
  doc: string;
  params: Record<string, ParamDef>;
  globals: Record<string, { label: string; default: number }>;
  preview?: ModulePreview;
}

// 结构化错误定位（core/commands.ts 的 CommandError 子集，UI 只认这几键）
export interface FormError {
  code: string;
  message: string;
  cabinetId?: string | undefined;
  field?: string | undefined;            // param.K 形式 → 定位到具体输入框
  constraintIndex?: number | undefined;  // 柜体级（跨字段约束）→ 卡片头部
}

export function buildForm(
  mod: ModuleMeta,
  values: Record<string, number>,
  onChange: (key: string, value: number) => void,
): HTMLElement {
  const form = document.createElement('form');
  form.className = 'param-form';
  form.dataset.module = mod.id;
  for (const [key, def] of Object.entries(mod.params)) {
    const row = document.createElement('div');
    row.className = 'param-row';
    row.dataset.paramRow = key;

    const label = document.createElement('label');
    label.className = 'param-label';
    label.textContent = def.label;
    label.htmlFor = `param-${mod.id}-${key}`;

    const input = document.createElement('input');
    input.type = 'number';
    input.id = `param-${mod.id}-${key}`;
    input.dataset.param = key;
    input.min = String(def.min);
    input.max = String(def.max);
    input.step = 'any';
    input.value = String(values[key] ?? def.default);
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (Number.isFinite(v)) onChange(key, v);
    });

    const hint = document.createElement('span');
    hint.className = 'param-hint';
    hint.textContent = `${def.min} ~ ${def.max}`;

    row.append(label, input, hint);
    form.append(row);
  }
  return form;
}

// 标红：field = param.K → 该输入框 + .error；constraintIndex → 柜体级 .cabinet-error 头部
export function markError(formEl: HTMLElement, error: FormError): void {
  const field = error.field;
  if (field !== undefined && field.startsWith('param.')) {
    const input = formEl.querySelector<HTMLInputElement>(`input[data-param="${field.slice('param.'.length)}"]`);
    if (input) {
      input.classList.add('error');
      const row = input.closest('.param-row') ?? input.parentElement;
      if (row) {
        const msg = document.createElement('div');
        msg.className = 'field-error';
        msg.textContent = error.message;
        row.append(msg);
      }
      return;
    }
  }
  const box = document.createElement('div');
  box.className = 'cabinet-error';
  box.textContent = error.constraintIndex !== undefined
    ? `约束 ${error.constraintIndex + 1}：${error.message}`
    : error.message;
  formEl.prepend(box);
}
