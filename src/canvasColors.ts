import type KanbanPlugin from 'src/main';

/**
 * More preset colors in the canvas color menu (Obsidian has 6 + custom). Extra presets are
 * saved as plain hex colors, which every Obsidian shows, with or without this plugin.
 */
export const EXTRA_CANVAS_COLORS: { name: string; hex: string }[] = [
  { name: 'Blue', hex: '#3b82f6' },
  { name: 'Indigo', hex: '#6366f1' },
  { name: 'Pink', hex: '#ec4899' },
  { name: 'Teal', hex: '#14b8a6' },
  { name: 'Lime', hex: '#84cc16' },
  { name: 'Brown', hex: '#a16207' },
  { name: 'Gray', hex: '#6b7280' },
];

const DONE = 'mkColors';

export function registerCanvasColors(plugin: KanbanPlugin) {
  const watched = new WeakSet<HTMLElement>();

  const extend = (submenu: HTMLElement, canvas: any) => {
    if (submenu.dataset[DONE]) return;
    const custom = submenu.querySelector(':scope > .canvas-color-picker-custom');
    if (!custom) return; // not the color submenu
    submenu.dataset[DONE] = '1';
    const current = currentColor(canvas);
    for (const c of EXTRA_CANVAS_COLORS) {
      const item = createDiv({ cls: 'canvas-color-picker-item mod-canvas-color-custom mk-canvas-color' });
      item.style.setProperty('--canvas-color', c.hex);
      item.setAttribute('aria-label', c.name);
      item.setAttribute('data-tooltip-position', 'top');
      if (current === c.hex) {
        submenu.querySelectorAll('.is-active').forEach((el) => el.removeClass('is-active'));
        item.addClass('is-active');
      }
      item.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        for (const n of canvas.selection ?? []) n.setColor?.(c.hex);
        canvas.requestSave?.();
        // Close the submenu the way Obsidian does: click the active color button again.
        const btn = submenu.parentElement?.querySelector<HTMLElement>(':scope > .clickable-icon.is-active');
        if (btn) btn.click();
        else submenu.remove();
      });
      submenu.insertBefore(item, custom);
    }
  };

  const watch = () => {
    for (const leaf of plugin.app.workspace.getLeavesOfType('canvas')) {
      const view: any = leaf.view;
      const root: HTMLElement | undefined = view?.containerEl;
      if (!root || watched.has(root)) continue;
      watched.add(root);
      const obs = new MutationObserver((records) => {
        for (const r of records) {
          for (const n of Array.from(r.addedNodes)) {
            if (!(n instanceof HTMLElement)) continue;
            if (n.hasClass('canvas-submenu')) extend(n, view.canvas);
            else if (n.hasClass('canvas-color-picker-custom') && n.parentElement?.hasClass('canvas-submenu')) {
              extend(n.parentElement, view.canvas);
            }
          }
        }
      });
      obs.observe(root, { childList: true, subtree: true });
      plugin.register(() => obs.disconnect());
    }
  };
  watch();
  plugin.registerEvent(plugin.app.workspace.on('layout-change', watch));
}

function currentColor(canvas: any): string {
  const colors = new Set<string>();
  for (const n of canvas?.selection ?? []) colors.add(String(n.getData?.().color ?? n.color ?? '').toLowerCase());
  return colors.size === 1 ? [...colors][0] : '';
}
