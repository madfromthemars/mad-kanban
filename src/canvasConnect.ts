import type KanbanPlugin from 'src/main';

/**
 * Easier arrow connecting on every canvas (user's ask: "drop the end anywhere on a box,
 * better snapping"). While an arrow end is being dragged (`canvasEl.is-connecting`),
 * Obsidian asks `canvas.getIntersectingNodes(pointer ± 15)` and then attaches to the box
 * side closest to the pointer among ALL boxes found. That attaches to a group's edge when
 * you drop on a box inside the group, and 15 canvas px is tiny when zoomed out.
 * We answer that call with exactly one box:
 *  - the pointer is over boxes → the topmost real box (a group only if nothing else is there);
 *  - otherwise the nearest box within ~24 screen px.
 * Obsidian then picks that box's nearest side as before.
 */
const SCREEN_PX = 24;
const SCAN_MS = 1000;

type BBox = { minX: number; minY: number; maxX: number; maxY: number };

const contains = (b: BBox, x: number, y: number) => x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
const inside = (outer: BBox, inner: BBox) =>
  outer.minX <= inner.minX && outer.minY <= inner.minY && outer.maxX >= inner.maxX && outer.maxY >= inner.maxY;
const area = (b: BBox) => (b.maxX - b.minX) * (b.maxY - b.minY);
function dist(b: BBox, x: number, y: number) {
  const dx = Math.max(b.minX - x, 0, x - b.maxX);
  const dy = Math.max(b.minY - y, 0, y - b.maxY);
  return Math.hypot(dx, dy);
}
const isGroup = (n: any) => n?.getData?.()?.type === 'group';

export class CanvasConnect {
  constructor(private plugin: KanbanPlugin) {}

  start() {
    const p = this.plugin;
    p.registerInterval(window.setInterval(() => this.scan(), SCAN_MS));
    p.registerEvent(p.app.workspace.on('layout-change', () => this.scan()));
    this.scan();
  }

  scan() {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType('canvas')) {
      const canvas = (leaf.view as any)?.canvas;
      if (canvas && !canvas.__mkConnect && typeof canvas.getIntersectingNodes === 'function') this.patch(canvas);
    }
  }

  private patch(canvas: any) {
    const orig = canvas.getIntersectingNodes;
    canvas.__mkConnect = true;
    // A new drag = a new arrow: forget the remembered fixed end.
    canvas.wrapperEl?.addEventListener('pointerdown', () => { canvas.__mkSrc = undefined; }, true);
    canvas.getIntersectingNodes = function (this: any, box: BBox): any[] {
      const found = orig.call(this, box);
      // Only the arrow-end probe (pointer ± objectSnapDistance, a square of exactly 2× that).
      // The same method also picks which boxes to draw (virtualize: the whole viewport), and
      // answering that with one box hid every other box while dragging an arrow.
      const probe = 2 * (Number(this.config?.objectSnapDistance) || 15);
      const isProbe =
        Math.abs(box.maxX - box.minX - probe) < 0.5 && Math.abs(box.maxY - box.minY - probe) < 0.5;
      if (!isProbe || !this.canvasEl?.classList?.contains('is-connecting')) {
        this.__mkSrc = undefined;
        return found;
      }
      try {
        // Remember the fixed end on the first move: once the arrow snaps, both ends are real.
        if (this.__mkSrc === undefined) this.__mkSrc = sourceOf(this);
        return pick(this, box, this.__mkSrc) ?? found;
      } catch {
        return found;
      }
    };
  }
}

/** The end being dragged belongs to an edge whose other end is a pretend node (not in canvas.nodes). */
function sourceOf(canvas: any): any {
  for (const e of canvas.edges?.values?.() ?? []) {
    const from = e.from?.node;
    const to = e.to?.node;
    const fromReal = from && canvas.nodes.get(from.id) === from;
    const toReal = to && canvas.nodes.get(to.id) === to;
    if (fromReal && !toReal) return from;
    if (toReal && !fromReal) return to;
  }
  return null;
}

function pick(canvas: any, box: BBox, src: any): any[] | null {
  const x = (box.minX + box.maxX) / 2;
  const y = (box.minY + box.maxY) / 2;
  const scale = Number(canvas.scale) || 1;
  const r = Math.max((box.maxX - box.minX) / 2, SCREEN_PX / scale);
  const srcBox: BBox | null = src?.getBBox?.() ?? null;
  const cands: any[] = canvas.nodeIndex
    .search({ minX: x - r, minY: y - r, maxX: x + r, maxY: y + r })
    .filter((n: any) => n !== src && !(srcBox && isGroup(n) && inside(n.getBBox(), srcBox)));

  const under = cands.filter((n) => contains(n.getBBox(), x, y));
  if (under.length) {
    const boxes = under.filter((n) => !isGroup(n));
    if (boxes.length) {
      boxes.sort((a, b) => (Number(b.zIndex) || 0) - (Number(a.zIndex) || 0));
      return [boxes[0]];
    }
    under.sort((a, b) => area(a.getBBox()) - area(b.getBBox()));
    return [under[0]];
  }
  let best: any = null;
  let bestD = Infinity;
  for (const n of cands) {
    const d = dist(n.getBBox(), x, y);
    if (d <= r && (d < bestD || (d === bestD && isGroup(best) && !isGroup(n)))) {
      best = n;
      bestD = d;
    }
  }
  return best ? [best] : [];
}
