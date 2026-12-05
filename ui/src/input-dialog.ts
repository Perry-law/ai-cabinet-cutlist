function close(dialog: HTMLDialogElement, value = ''): void {
  if (typeof dialog.close === 'function') dialog.close(value);
  else {
    dialog.returnValue = value;
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
  }
}
function show(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}
function baseDialog(titleText: string): { dialog: HTMLDialogElement; form: HTMLFormElement } {
  const dialog = document.createElement('dialog'); dialog.className = 'operator-dialog input-dialog';
  const shell = document.createElement('div'); shell.className = 'dialog-shell compact';
  const header = document.createElement('header'); header.className = 'dialog-header';
  const title = document.createElement('h2'); title.textContent = titleText; title.id = 'input-dialog-title';
  header.append(title); shell.append(header);
  const form = document.createElement('form'); form.className = 'input-dialog-form';
  form.setAttribute('aria-labelledby', title.id); shell.append(form); dialog.append(shell);
  dialog.setAttribute('aria-labelledby', title.id);
  return { dialog, form };
}

export function askText(titleText: string, initial = '', hint = ''): Promise<string | null> {
  return new Promise(resolve => {
    const { dialog, form } = baseDialog(titleText);
    const label = document.createElement('label'); label.className = 'settings-field-copy'; label.textContent = hint;
    const input = document.createElement('input'); input.type = 'text'; input.value = initial; input.autocomplete = 'off';
    input.setAttribute('aria-label', titleText); label.append(input);
    const error = document.createElement('div'); error.className = 'settings-error'; error.setAttribute('role', 'alert');
    const actions = document.createElement('div'); actions.className = 'dialog-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn'; cancel.textContent = '取消';
    cancel.addEventListener('click', () => close(dialog));
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn primary'; submit.textContent = '确定';
    actions.append(cancel, submit); form.append(label, error, actions);
    form.addEventListener('submit', event => {
      event.preventDefault(); const value = input.value.trim();
      if (!value) { error.textContent = '请填写名称'; input.focus(); return; }
      close(dialog, value);
    });
    dialog.addEventListener('close', () => { resolve(dialog.returnValue || null); dialog.remove(); }, { once: true });
    document.body.append(dialog); show(dialog); input.focus(); input.select();
  });
}

export function askChoice(titleText: string, choices: string[]): Promise<string | null> {
  return new Promise(resolve => {
    const { dialog, form } = baseDialog(titleText);
    const select = document.createElement('select'); select.setAttribute('aria-label', titleText);
    for (const choice of choices) { const option = document.createElement('option'); option.value = choice; option.textContent = choice; select.append(option); }
    const actions = document.createElement('div'); actions.className = 'dialog-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn'; cancel.textContent = '取消';
    cancel.addEventListener('click', () => close(dialog));
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn primary'; submit.textContent = '打开项目';
    actions.append(cancel, submit); form.append(select, actions);
    form.addEventListener('submit', event => { event.preventDefault(); close(dialog, select.value); });
    dialog.addEventListener('close', () => { resolve(dialog.returnValue || null); dialog.remove(); }, { once: true });
    document.body.append(dialog); show(dialog); select.focus();
  });
}
