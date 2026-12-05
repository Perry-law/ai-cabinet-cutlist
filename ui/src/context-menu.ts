export interface ContextMenuItem {
  label: string;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
  separator?: false;
}
export interface ContextMenuSeparator { separator: true }
export type ContextMenuEntry = ContextMenuItem | ContextMenuSeparator;
export interface ContextMenuRequest { x: number; y: number; returnFocus?: HTMLElement }

const actionable = (menu: HTMLElement): HTMLButtonElement[] =>
  [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];

/** Small, keyboard-operable object menu shared by mouse, touch button, and context-menu key. */
export function showContextMenu(options: ContextMenuRequest & { items: ContextMenuEntry[]; label?: string }): HTMLElement {
  document.querySelector<HTMLElement>('.context-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', options.label ?? '对象操作');
  menu.tabIndex = -1;

  for (const entry of options.items) {
    if (entry.separator) {
      const separator = document.createElement('div');
      separator.className = 'context-menu-separator';
      separator.setAttribute('role', 'separator');
      menu.append(separator);
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `context-menu-item${entry.danger ? ' danger' : ''}`;
    button.setAttribute('role', 'menuitem');
    button.textContent = entry.label;
    button.disabled = Boolean(entry.disabled);
    button.addEventListener('click', () => {
      if (button.disabled) return;
      close(false);
      entry.run();
    });
    menu.append(button);
  }

  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const width = rect.width || 224;
  const height = rect.height || Math.max(36, actionable(menu).length * 36 + options.items.filter(x => 'separator' in x && x.separator).length * 9 + 10);
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
  menu.style.left = `${Math.max(8, Math.min(options.x, viewportWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(options.y, viewportHeight - height - 8))}px`;

  let closed = false;
  const outside = (event: PointerEvent) => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    close(false);
  };
  const close = (restoreFocus: boolean) => {
    if (closed) return;
    closed = true;
    document.removeEventListener('pointerdown', outside, true);
    menu.remove();
    if (restoreFocus && options.returnFocus?.isConnected) options.returnFocus.focus();
  };
  menu.addEventListener('keydown', event => {
    const items = actionable(menu);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!items.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); items.at(-1)?.focus(); }
    else if (event.key === 'Tab') close(false);
  });
  document.addEventListener('pointerdown', outside, true);
  actionable(menu)[0]?.focus();
  return menu;
}

export function bindContextMenu(target: HTMLElement, open: (request: ContextMenuRequest) => void): void {
  target.setAttribute('aria-haspopup', 'menu');
  const pointer = (event: MouseEvent) => {
    event.preventDefault();
    open({ x: event.clientX, y: event.clientY, returnFocus: target });
  };
  const keyboard = (event: KeyboardEvent) => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    event.preventDefault();
    const rect = target.getBoundingClientRect();
    open({ x: rect.left, y: rect.bottom, returnFocus: target });
  };
  target.addEventListener('contextmenu', pointer);
  target.addEventListener('keydown', keyboard);
}
