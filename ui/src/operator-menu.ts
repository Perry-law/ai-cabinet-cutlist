export interface OperatorMenuItem {
  label: string;
  run: () => void;
  active?: boolean;
  disabled?: boolean;
  key?: string;
}
export interface OperatorMenuGroup { label: string; items: OperatorMenuItem[] }

const outsideListeners = new WeakSet<Document>();

const button = (item: OperatorMenuItem): HTMLButtonElement => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `menu-item${item.active ? ' active' : ''}`;
  if (item.key) b.dataset.menuAction = item.key;
  b.textContent = item.label;
  b.disabled = Boolean(item.disabled);
  b.addEventListener('click', () => item.run());
  return b;
};

/** Native disclosure menus: keyboard-operable summaries, no fake menu roles or duplicate commands. */
export function buildOperatorMenus(groups: OperatorMenuGroup[]): HTMLElement {
  const nav = document.createElement('nav');
  nav.className = 'operator-menus';
  nav.setAttribute('aria-label', '主菜单');
  if (!outsideListeners.has(document)) {
    document.addEventListener('pointerdown', event => {
      const target = event.target as Node | null;
      document.querySelectorAll<HTMLElement>('nav.operator-menus').forEach(current => {
        if (target && current.contains(target)) return;
        current.querySelectorAll<HTMLDetailsElement>('.operator-menu[open]').forEach(menu => { menu.open = false; });
      });
    });
    outsideListeners.add(document);
  }

  for (const group of groups) {
    const details = document.createElement('details');
    details.className = 'operator-menu';
    const summary = document.createElement('summary');
    summary.textContent = group.label;
    summary.setAttribute('aria-label', `${group.label}菜单`);
    const items = document.createElement('div');
    items.className = 'operator-menu-items';
    for (const item of group.items) {
      const b = button(item);
      b.addEventListener('click', () => {
        nav.querySelectorAll<HTMLDetailsElement>('.operator-menu[open]').forEach(menu => { menu.open = false; });
      });
      items.append(b);
    }
    details.append(summary, items);
    details.addEventListener('toggle', () => {
      if (details.open) nav.querySelectorAll<HTMLDetailsElement>('.operator-menu[open]').forEach(menu => {
        if (menu !== details) menu.open = false;
      });
    });
    nav.append(details);
  }

  nav.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const open = [...nav.querySelectorAll<HTMLDetailsElement>('.operator-menu[open]')].at(-1);
    if (!open) return;
    event.preventDefault();
    const summary = open.querySelector('summary');
    open.open = false;
    summary?.focus();
  });
  return nav;
}
