import { FuzzyMatch, FuzzySuggestModal, Menu, getIconIds, setIcon } from 'obsidian';

import type KanbanPlugin from 'src/main';

/**
 * Icons on canvases: a text box whose whole text is `icon:<name>` (a lucide icon name,
 * e.g. `icon:rocket`) is drawn as that icon, with no box around it. It's still a plain text
 * box, so moving, resizing, colors, arrows, Cmd+D and shared-canvas sync work as usual;
 * the box color colors the icon. Without the plugin the box just shows `icon:rocket`.
 */
const ICON_ONLY = /^\s*icon:([a-z0-9-]+)\s*$/i;
const BOX = { width: 64, height: 64 };
const SCAN_MS = 1000;

/** Shown first when the picker opens, before typing. */
const COMMON = [
  'star', 'heart', 'check', 'x', 'circle-check', 'circle-x', 'triangle-alert', 'info', 'circle-help',
  'lightbulb', 'rocket', 'flag', 'bookmark', 'target', 'zap', 'trophy', 'user', 'users', 'calendar',
  'clock', 'mail', 'phone', 'message-circle', 'house', 'settings', 'lock', 'key', 'database', 'server',
  'cloud', 'code', 'bug', 'git-branch', 'file', 'folder', 'image', 'link', 'arrow-right', 'arrow-down',
  'arrow-left', 'arrow-up', 'dollar-sign', 'shopping-cart', 'smartphone', 'monitor', 'globe', 'map-pin',
  'truck', 'package', 'box', 'gamepad-2', 'sword', 'shield', 'skull', 'flame', 'sparkles', 'music',
];

const norm = (name: string) => name.replace(/^lucide-/, '');

function iconNames(): string[] {
  const all = new Set(getIconIds().filter((i) => i.startsWith('lucide-')).map(norm));
  const first = COMMON.filter((n) => all.has(n));
  const rest = [...all].filter((n) => !first.includes(n)).sort();
  return [...first, ...rest];
}

export class CanvasIcons {
  private sigs = new WeakMap<any, string>();

  constructor(private plugin: KanbanPlugin) {}

  start() {
    const p = this.plugin;
    const ws = p.app.workspace;
    p.registerInterval(window.setInterval(() => this.scan(), SCAN_MS));
    p.registerEvent(ws.on('layout-change', () => this.scan()));
    p.registerEvent(ws.on('active-leaf-change', () => this.scan()));
    p.registerEvent(p.app.vault.on('modify', (f) => f.path.endsWith('.canvas') && window.setTimeout(() => this.scan(), 50)));
    p.addCommand({
      id: 'canvas-add-icon',
      name: 'Add an icon to this canvas',
      checkCallback: (checking) => {
        const canvas = this.activeCanvas();
        if (!canvas || canvas.readonly) return false;
        if (!checking) this.pick((name) => this.addIcon(canvas, name));
        return true;
      },
    });
    p.registerEvent(
      (ws as any).on('canvas:node-menu', (menu: Menu, node: any) => {
        if (!node || node.canvas?.readonly || !this.iconOf(node)) return;
        menu.addItem((i) =>
          i
            .setSection('canvas')
            .setTitle('Change icon')
            .setIcon('lucide-replace')
            .onClick(() => this.pick((name) => this.setNodeIcon(node, name)))
        );
      })
    );
  }

  private activeCanvas(): any {
    const view: any = this.plugin.app.workspace.activeLeaf?.view;
    return view?.getViewType?.() === 'canvas' ? view.canvas : null;
  }

  private iconOf(node: any): string | null {
    const data = node?.getData?.();
    if (data?.type !== 'text') return null;
    return ICON_ONLY.exec(data.text || '')?.[1]?.toLowerCase() ?? null;
  }

  scan() {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType('canvas')) {
      const view = leaf.view as any;
      const canvas = view?.canvas;
      if (!canvas?.nodes) continue;
      this.addToolbarButton(view);
      for (const node of canvas.nodes.values()) {
        const name = this.iconOf(node);
        if (!name) {
          if (this.sigs.has(node)) this.clear(node);
          continue;
        }
        if (this.sigs.get(node) === name && node.contentEl?.querySelector(':scope > .mk-canvas-icon')) continue;
        this.sigs.set(node, name);
        this.render(node, name);
      }
    }
  }

  private clear(node: any) {
    this.sigs.delete(node);
    node.nodeEl?.classList.remove('mk-canvas-icon-node');
    node.contentEl?.querySelectorAll(':scope > .mk-canvas-icon').forEach((el: HTMLElement) => el.remove());
  }

  private render(node: any, name: string) {
    const host: HTMLElement | undefined = node.contentEl;
    if (!host) return;
    host.querySelectorAll(':scope > .mk-canvas-icon').forEach((el) => el.remove());
    node.nodeEl?.classList.add('mk-canvas-icon-node');
    const el = host.createDiv({ cls: 'mk-canvas-icon' });
    setIcon(el, `lucide-${name}`);
    if (!el.querySelector('svg')) {
      el.addClass('is-unknown');
      el.setText(`icon:${name}?`);
      el.title = `No icon called “${name}”. Right-click → Change icon.`;
    }
  }

  private addToolbarButton(view: any) {
    const menu: HTMLElement | null = view?.containerEl?.querySelector('.canvas-card-menu');
    if (!menu || menu.querySelector('.mk-canvas-add-icon') || view.canvas?.readonly) return;
    const btn = menu.createDiv({ cls: 'canvas-card-menu-button mk-canvas-add-icon' });
    for (const icon of ['smile-plus', 'shapes', 'smile']) {
      setIcon(btn, icon);
      if (btn.querySelector('svg')) break;
    }
    btn.setAttribute('aria-label', 'Add an icon');
    btn.setAttribute('data-tooltip-position', 'top');
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.pick((name) => this.addIcon(view.canvas, name));
    });
  }

  pick(onPick: (name: string) => void) {
    new IconPicker(this.plugin, onPick).open();
  }

  addIcon(canvas: any, name: string) {
    const c = typeof canvas.posCenter === 'function' ? canvas.posCenter() : { x: canvas.x || 0, y: canvas.y || 0 };
    const pos = { x: c.x - BOX.width / 2, y: c.y - BOX.height / 2 };
    const node = canvas.createTextNode({ pos, size: { ...BOX }, text: `icon:${name}`, focus: false, save: true });
    canvas.requestSave?.();
    if (node) {
      canvas.deselectAll?.();
      canvas.select?.(node);
    }
    this.scan();
  }

  private setNodeIcon(node: any, name: string) {
    node.setText?.(`icon:${name}`);
    node.canvas?.requestSave?.();
    this.scan();
  }
}

class IconPicker extends FuzzySuggestModal<string> {
  private names = iconNames();

  constructor(plugin: KanbanPlugin, private onPick: (name: string) => void) {
    super(plugin.app);
    this.setPlaceholder('Find an icon… (rocket, star, user, bug…)');
    this.limit = 80;
    this.modalEl.addClass('mk-icon-picker');
  }

  getItems() {
    return this.names;
  }

  getItemText(name: string) {
    return name.replace(/-/g, ' ');
  }

  renderSuggestion(m: FuzzyMatch<string>, el: HTMLElement) {
    el.addClass('mk-icon-option');
    const icon = el.createSpan({ cls: 'mk-icon-option-icon' });
    setIcon(icon, `lucide-${m.item}`);
    el.createSpan({ text: m.item.replace(/-/g, ' ') });
  }

  onChooseItem(name: string) {
    this.onPick(name);
  }
}
