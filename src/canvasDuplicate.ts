import { Menu, Platform } from 'obsidian';

import type KanbanPlugin from 'src/main';

/** How far the copy lands from the original (down-right), so it doesn't hide it. */
const OFFSET = { x: 40, y: 40 };

/**
 * Cmd/Ctrl+D on a canvas duplicates the selected boxes (and the arrows between them).
 * Obsidian has this only as a menu item on phones; on computers there is no shortcut.
 * Uses the same internal canvas calls as Obsidian's own phone "Duplicate".
 */
export function registerCanvasDuplicate(plugin: KanbanPlugin) {
  const activeCanvas = (): any => {
    const view: any = plugin.app.workspace.activeLeaf?.view;
    return view?.getViewType?.() === 'canvas' ? view.canvas : null;
  };

  // Cmd+D is Obsidian's default for "Delete paragraph", and app hotkeys stop at the first
  // match, so a command hotkey never fires. The canvas view's own scope is asked first,
  // so the key lives there; anything we don't handle goes on to the app's hotkeys.
  const bound = new WeakSet<object>();
  const bind = () => {
    for (const leaf of plugin.app.workspace.getLeavesOfType('canvas')) {
      const view: any = leaf.view;
      const scope = view?.scope;
      if (!scope || bound.has(scope)) continue;
      bound.add(scope);
      const handler = scope.register(['Mod'], 'D', (evt: KeyboardEvent, ctx: unknown) => {
        const canvas = view.canvas;
        if (canCopy(canvas)) {
          duplicate(canvas);
          return false;
        }
        return scope.parent?.handleKey ? scope.parent.handleKey(evt, ctx) : undefined;
      });
      plugin.register(() => scope.unregister(handler));
    }
  };
  bind();
  plugin.registerEvent(plugin.app.workspace.on('layout-change', bind));
  plugin.registerEvent(plugin.app.workspace.on('active-leaf-change', bind));

  plugin.addCommand({
    id: 'canvas-duplicate-selection',
    name: 'Duplicate selected canvas boxes (Cmd/Ctrl+D)',
    checkCallback: (checking) => {
      const canvas = activeCanvas();
      if (!canCopy(canvas)) return false;
      if (!checking) duplicate(canvas);
      return true;
    },
  });

  if (Platform.isMobile) return; // phones already have "Duplicate" in the box menu
  const addItem = (menu: Menu, canvas: any) => {
    if (!canCopy(canvas)) return;
    menu.addItem((i) =>
      i
        .setSection('action')
        .setTitle('Duplicate')
        .setIcon('lucide-files')
        .onClick(() => duplicate(canvas))
    );
  };
  const ws: any = plugin.app.workspace;
  plugin.registerEvent(ws.on('canvas:node-menu', (menu: Menu, node: any) => addItem(menu, node?.canvas)));
  plugin.registerEvent(ws.on('canvas:selection-menu', (menu: Menu, canvas: any) => addItem(menu, canvas)));
}

function canCopy(canvas: any) {
  if (!canvas || canvas.readonly || !canvas.selection?.size) return false;
  if (typeof canvas.getSelectionData !== 'function' || typeof canvas.cloneData !== 'function') return false;
  // Typing inside a box: leave Cmd+D to the text editor.
  for (const n of canvas.selection) if (n?.isEditing) return false;
  return true;
}

function duplicate(canvas: any) {
  const data = canvas.getSelectionData();
  if (!data?.nodes?.length) return;
  const copy = canvas.cloneData(data, OFFSET);
  const added = canvas.importData(copy, false);
  canvas.deselectAll();
  if (added) for (const n of added) canvas.select(n);
  canvas.requestSave();
}
