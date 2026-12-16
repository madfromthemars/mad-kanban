import type KanbanPlugin from 'src/main';

/**
 * Canvas text boxes are centered by default (user's choice), but Advanced Canvas's
 * Left / Center / Right buttons must still work. Advanced Canvas stores Left as
 * `styleAttributes.textAlign: null` and leaves the key out when nothing was picked, so:
 * no key → center (ours), null → left, "center"/"right" → that.
 * The result goes on the box and on its editor iframe as `data-mk-align`; styles.less
 * centers only `[data-mk-align=center]`.
 */
export type Align = 'center' | 'left' | 'right';

export function alignOf(data: any): Align | null {
  if (data?.type !== 'text') return null;
  const sa = data.styleAttributes;
  if (!sa || typeof sa !== 'object' || !('textAlign' in sa)) return 'center';
  return sa.textAlign === 'center' || sa.textAlign === 'right' ? sa.textAlign : 'left';
}

const SCAN_MS = 1000;

export class CanvasAlign {
  constructor(private plugin: KanbanPlugin) {}

  start() {
    const p = this.plugin;
    const ws: any = p.app.workspace;
    p.registerInterval(window.setInterval(() => this.scan(), SCAN_MS));
    p.registerEvent(ws.on('layout-change', () => this.scan()));
    // Advanced Canvas events: apply at once when a button is clicked or editing starts.
    p.registerEvent(ws.on('advanced-canvas:node-changed', (_c: any, node: any) => this.apply(node)));
    p.registerEvent(
      ws.on('advanced-canvas:node-editing-state-changed', (_c: any, node: any) => {
        this.apply(node);
        window.setTimeout(() => this.apply(node), 50); // the editor iframe appears a tick later
      })
    );
  }

  scan() {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType('canvas')) {
      const canvas = (leaf.view as any)?.canvas;
      if (!canvas?.nodes) continue;
      for (const node of canvas.nodes.values()) this.apply(node);
    }
  }

  apply(node: any) {
    const align = alignOf(node?.getData?.());
    set(node?.nodeEl, align);
    let body: HTMLElement | null = null;
    try {
      body = node?.nodeEl?.querySelector('iframe')?.contentDocument?.body ?? null;
    } catch {
      body = null;
    }
    set(body, align);
  }
}

function set(el: HTMLElement | null | undefined, align: Align | null) {
  if (!el) return;
  if (!align) {
    if (el.dataset.mkAlign) delete el.dataset.mkAlign;
  } else if (el.dataset.mkAlign !== align) el.dataset.mkAlign = align;
}
