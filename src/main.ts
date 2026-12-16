import { around } from 'monkey-around';
import {
  App,
  MarkdownView,
  Menu,
  Modal,
  Notice,
  Platform,
  Plugin,
  TFile,
  TFolder,
  ViewState,
  WorkspaceLeaf,
  debounce,
} from 'obsidian';
import { render, unmountComponentAtNode, useEffect, useState } from 'preact/compat';

import { createApp } from './DragDropApp';
import { KanbanView, kanbanIcon, kanbanViewType } from './KanbanView';
import { KanbanSettings, KanbanSettingsTab } from './Settings';
import { StateManager } from './StateManager';

import { getParentWindow } from './dnd/util/getWindow';
import { hasFrontmatterKey } from './helpers';
import { t } from './lang/helpers';
import { basicFrontmatter, frontmatterKey } from './parsers/common';
import { migrateBoardFolder, parentDirPath } from './kanbanFileHelpers';
import { clearCardCaches } from './components/Item/ItemContent';
import { TeamManager } from './team/TeamManager';
import { NotesSync, notesEditorExtension } from './team/notes/NotesSync';
import { NotesTrashModal, NotesVersionsModal, statusBar as notesStatusBar } from './team/notes/ui';
import { VaultModal } from './team/vault/ui';
import { FileIcons } from './fileIcons';
import { PASSWORDS_EXT, PASSWORDS_VIEW, PasswordsView } from './team/vault/files';
import { TagColor } from './components/types';
import { addMissingTagColors, byTag, readSettingsBlock, sameTagColor } from './tagColors';
import { ErrorReporter } from './ErrorReporter';
import { teamBoardIdKey } from './team/types';
import { PluginUpdater } from './team/PluginUpdater';
import { Companions } from './team/Companions';
import { CanvasCards } from './team/canvasCards';
import { registerCanvasDuplicate } from './canvasDuplicate';
import { CanvasAlign } from './canvasAlign';
import { CanvasConnect } from './canvasConnect';
import { CanvasIcons } from './canvasIcons';
import { registerCanvasColors } from './canvasColors';
import { bindCardRefClicks } from './cardRefOpen';
import { bindPhoneKeyboard } from './phoneKeyboard';
import { CardRefSuggest } from './components/Editor/CardRefSuggest';

interface WindowRegistry {
  viewMap: Map<string, KanbanView>;
  viewStateReceivers: Array<(views: KanbanView[]) => void>;
  appRoot: HTMLElement;
}

function getEditorClass(app: App) {
  const md = app.embedRegistry.embedByExtension.md(
    { app: app, containerEl: createDiv(), state: {} },
    null,
    ''
  );

  md.load();
  md.editable = true;
  md.showEditor();

  const MarkdownEditor = Object.getPrototypeOf(Object.getPrototypeOf(md.editMode)).constructor;

  md.unload();

  return MarkdownEditor;
}

class NewKanbanModal extends Modal {
  defaultValue: string;
  onSubmit: (value: string | null) => void;
  submitted: boolean = false;
  inputEl: HTMLInputElement;

  constructor(app: App, defaultValue: string, onSubmit: (value: string | null) => void) {
    super(app);
    this.defaultValue = defaultValue;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('kanban-plugin__new-board-modal');

    contentEl.createEl('h2', { text: t('New kanban board') });

    this.inputEl = contentEl.createEl('input', {
      type: 'text',
      placeholder: t('Untitled Kanban'),
    });
    this.inputEl.addClass('kanban-plugin__new-board-input');
    this.inputEl.value = this.defaultValue;
    this.inputEl.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter') {
        evt.preventDefault();
        this.submit();
      }
    });

    const actions = contentEl.createDiv({ cls: 'kanban-plugin__new-board-actions' });
    const createButton = actions.createEl('button', {
      text: t('Create new board'),
      cls: 'mod-cta',
    });
    const cancelButton = actions.createEl('button', { text: t('Cancel') });

    createButton.addEventListener('click', () => this.submit());
    cancelButton.addEventListener('click', () => this.close());

    setTimeout(() => this.inputEl.focus(), 0);
  }

  submit() {
    if (this.submitted) return;
    this.submitted = true;
    this.onSubmit(this.inputEl.value);
    this.close();
  }

  onClose() {
    this.contentEl.empty();
    if (!this.submitted) {
      this.onSubmit(null);
    }
  }
}

export default class KanbanPlugin extends Plugin {
  settingsTab: KanbanSettingsTab;
  settings: KanbanSettings = {};
  team: TeamManager;
  updater: PluginUpdater;
  companions: Companions;
  canvasCards: CanvasCards;

  // leafid => view mode
  kanbanFileModes: Record<string, string> = {};
  stateManagers: Map<TFile, StateManager> = new Map();

  windowRegistry: Map<Window, WindowRegistry> = new Map();

  _loaded: boolean = false;

  isShiftPressed: boolean = false;

  async loadSettings() {
    this.settings = Object.assign({}, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  unload(): void {
    super.unload();
    Promise.all(
      this.app.workspace.getLeavesOfType(kanbanViewType).map((leaf) => {
        this.kanbanFileModes[leaf.id] = 'markdown';
        return this.setMarkdownView(leaf);
      })
    );
  }

  onunload() {
    this.errors?.stop();
    this.MarkdownEditor = null;
    this.team?.destroy();
    this.updater?.destroy();
    this.companions?.destroy();
    this.canvasCards?.destroy();
    this.windowRegistry.forEach((reg, win) => {
      reg.viewStateReceivers.forEach((fn) => fn([]));
      this.unmount(win);
    });

    this.unmount(window);

    this.stateManagers.clear();
    this.windowRegistry.clear();
    this.kanbanFileModes = {};

    this.app.workspace.unregisterHoverLinkSource(frontmatterKey);
  }

  MarkdownEditor: any;
  errors: ErrorReporter;

  /** Record an error in errors.log and send it to the team server. */
  reportError(context: string, error: unknown, meta?: Record<string, unknown>) {
    this.errors?.report(context, error, meta);
  }

  reportWarning(context: string, error: unknown, meta?: Record<string, unknown>) {
    this.errors?.warn(context, error, meta);
  }

  async onload() {
    await this.loadSettings();

    this.errors = new ErrorReporter(this);
    await this.errors.start();

    this.MarkdownEditor = getEditorClass(this.app);
    // Team/<project>/Passwords.mkpass opens that project's passwords (team/vault/files.ts).
    this.registerView(PASSWORDS_VIEW, (leaf) => new PasswordsView(leaf, this.team));
    this.registerExtensions([PASSWORDS_EXT], PASSWORDS_VIEW);
    this.team = new TeamManager(this);
    void this.team.load();
    new FileIcons(this).start();
    // "Open in Obsidian" on a pairing page (from another device's Add-a-device QR code).
    this.registerObsidianProtocolHandler('mad-kanban', (params) => this.team.handleProtocol(params));
    this.updater = new PluginUpdater(this);
    this.updater.start();
    this.companions = new Companions(this);
    this.companions.start();
    this.canvasCards = new CanvasCards(this);
    this.canvasCards.start();
    registerCanvasDuplicate(this);
    new CanvasIcons(this).start();
    registerCanvasColors(this);

    new CanvasAlign(this).start();
    new CanvasConnect(this).start();
    this.registerEvent(
      this.app.workspace.on('window-open', (_: unknown, win: Window) => {
        this.mount(win);
      })
    );

    this.registerEvent(
      this.app.workspace.on('window-close', (_: unknown, win: Window) => {
        this.unmount(win);
      })
    );

    this.settingsTab = new KanbanSettingsTab(this, {
      onSettingsChange: async (newSettings) => {
        // The team connection is written only by the team manager (sign-in, device keys,
        // server moves). The settings tab works on a copy that may hold an older key.
        const next = { ...newSettings };
        for (const key of ['team-server-url', 'team-token', 'team-client-id'] as const) {
          if (this.settings[key] === undefined) delete next[key];
          else next[key] = this.settings[key];
        }
        this.settings = next;
        await this.saveSettings();
        void this.team.configureFromSettings();
        void this.team.updateNotes();

        // Force a complete re-render when settings change
        this.stateManagers.forEach((stateManager) => {
          stateManager.forceRefresh();
        });
      },
    });

    this.addSettingTab(this.settingsTab);

    this.registerView(kanbanViewType, (leaf) => new KanbanView(leaf, this));
    this.registerMonkeyPatches();
    this.registerCommands();
    this.registerEvents();

    // Mount an empty component to start; views will be added as we go
    this.mount(window);

    this.app.workspace.floatingSplit?.children?.forEach((c) => {
      this.mount(c.win);
    });

    this.registerEditorSuggest(new CardRefSuggest(this));
    // Shared project notes: live editing in notes under the team folder.
    this.registerEditorExtension(notesEditorExtension(() => this.team?.notes ?? null));
    this.setupNotesStatusBar();
    this.registerDomEvent(window, 'keydown', this.handleShift);
    this.registerDomEvent(window, 'keyup', this.handleShift);

    this.app.workspace.onLayoutReady(() => {
      void this.collectTagColorsFromVault();
    });

    this.addRibbonIcon(kanbanIcon, t('Open a team board'), () => {
      void this.team.joinTeamBoard();
    });
  }

  // ---------- shared project notes ----------

  private setupNotesStatusBar() {
    const el = this.addStatusBarItem();
    el.hide();
    let off: (() => void) | null = null;
    const attach = (sync: NotesSync | null) => {
      off?.();
      off = null;
      if (!sync) return el.hide();
      el.show();
      off = notesStatusBar(el, sync);
    };
    this.team.emitter.on('notes', attach);
    this.register(() => {
      off?.();
      this.team?.emitter.off('notes', attach);
    });
    attach(this.team.notes);
  }

  // ---------- shared tag colors ----------

  /** Replace the global tag-color list and repaint every open board. */
  setGlobalTagColors(list: TagColor[]) {
    this.settings = { ...this.settings, 'tag-colors': list };
    if (this.settingsTab?.settingsManager) this.settingsTab.settingsManager.settings = this.settings;
    void this.saveSettings();
    this.stateManagers.forEach((sm) => {
      sm.compileSettings();
      sm.settingsNotifiers.get('tag-colors')?.forEach((fn) => fn());
    });
  }

  /** Add colors for tags that don't have one yet. */
  addGlobalTagColors(colors: TagColor[] | undefined) {
    const { list, added } = addMissingTagColors(this.settings['tag-colors'], colors);
    if (added.length) this.setGlobalTagColors(list);
  }

  /** Set (override) colors for specific tags. */
  overrideGlobalTagColors(colors: TagColor[]) {
    if (!colors.length) return;
    const m = byTag(this.settings['tag-colors']);
    let changed = false;
    for (const t of colors) {
      if (!sameTagColor(m.get(t.tagKey), t)) {
        m.set(t.tagKey, t);
        changed = true;
      }
    }
    if (changed) this.setGlobalTagColors([...m.values()]);
  }

  /** A user changed tag colors in a board's settings: mirror that into the global list. */
  onBoardTagColorsEdited(prev: TagColor[] | undefined, next: TagColor[] | undefined) {
    const before = byTag(prev);
    const after = byTag(next);
    const m = byTag(this.settings['tag-colors']);
    let changed = false;
    for (const [k, t] of after) {
      if (!sameTagColor(before.get(k), t) && !sameTagColor(m.get(k), t)) {
        m.set(k, t);
        changed = true;
      }
    }
    for (const k of before.keys()) {
      if (!after.has(k) && m.has(k)) {
        m.delete(k);
        changed = true;
      }
    }
    if (changed) this.setGlobalTagColors([...m.values()]);
  }

  /** One pass over all boards in the vault, collecting their tag colors into the global list. */
  async collectTagColorsFromVault() {
    const found: TagColor[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm || !fm[frontmatterKey]) continue;
      try {
        const settings = readSettingsBlock(await this.app.vault.cachedRead(file));
        if (Array.isArray(settings?.['tag-colors'])) found.push(...settings['tag-colors']);
      } catch (e) {
        console.error('[Kanban] could not read board settings', file.path, e);
      }
    }
    this.addGlobalTagColors(found);
  }

  handleShift = (e: KeyboardEvent) => {
    this.isShiftPressed = e.shiftKey;
  };

  getKanbanViews(win: Window) {
    const reg = this.windowRegistry.get(win);

    if (reg) {
      return Array.from(reg.viewMap.values());
    }

    return [];
  }

  getKanbanView(id: string, win: Window) {
    const reg = this.windowRegistry.get(win);

    if (reg?.viewMap.has(id)) {
      return reg.viewMap.get(id);
    }

    for (const reg of this.windowRegistry.values()) {
      if (reg.viewMap.has(id)) {
        return reg.viewMap.get(id);
      }
    }

    return null;
  }

  getStateManager(file: TFile) {
    return this.stateManagers.get(file);
  }

  getStateManagerFromViewID(id: string, win: Window) {
    const view = this.getKanbanView(id, win);

    if (!view) {
      return null;
    }

    return this.stateManagers.get(view.file);
  }

  useKanbanViews(win: Window): KanbanView[] {
    const [state, setState] = useState(this.getKanbanViews(win));

    useEffect(() => {
      const reg = this.windowRegistry.get(win);

      reg?.viewStateReceivers.push(setState);

      return () => {
        reg?.viewStateReceivers.remove(setState);
      };
    }, [win]);

    return state;
  }

  addView(view: KanbanView, data: string, shouldParseData: boolean) {
    const win = view.getWindow();
    const reg = this.windowRegistry.get(win);

    if (!reg) return;
    if (!reg.viewMap.has(view.id)) {
      reg.viewMap.set(view.id, view);
    }

    const file = view.file;

    if (this.stateManagers.has(file)) {
      this.stateManagers.get(file).registerView(view, data, shouldParseData);
    } else {
      this.stateManagers.set(
        file,
        new StateManager(
          this.app,
          view,
          data,
          () => this.stateManagers.delete(file),
          () => this.settings,
          this
        )
      );
    }

    reg.viewStateReceivers.forEach((fn) => fn(this.getKanbanViews(win)));
  }

  removeView(view: KanbanView) {
    const entry = Array.from(this.windowRegistry.entries()).find(([, reg]) => {
      return reg.viewMap.has(view.id);
    }, []);

    if (!entry) return;

    const [win, reg] = entry;
    const file = view.file;

    if (reg.viewMap.has(view.id)) {
      reg.viewMap.delete(view.id);
    }

    if (this.stateManagers.has(file)) {
      this.stateManagers.get(file).unregisterView(view);
      reg.viewStateReceivers.forEach((fn) => fn(this.getKanbanViews(win)));
    }
  }

  handleViewFileRename(view: KanbanView, oldPath: string) {
    const win = view.getWindow();
    if (!this.windowRegistry.has(win)) {
      return;
    }

    const reg = this.windowRegistry.get(win);
    const oldId = `${view.leaf.id}:::${oldPath}`;

    if (reg.viewMap.has(oldId)) {
      reg.viewMap.delete(oldId);
    }

    if (!reg.viewMap.has(view.id)) {
      reg.viewMap.set(view.id, view);
    }

    // Check if the board moved to a different directory
    const oldParent = oldPath.split('/').slice(0, -1).join('/');
    const newParent = parentDirPath(view.file);

    if (oldParent !== newParent) {
      // Clear stale caches immediately
      clearCardCaches();

      // Delay slightly to let Obsidian finish all rename operations,
      // then migrate the _folder structure and update links
      setTimeout(async () => {
        try {
          await migrateBoardFolder(this.app, view.file, oldPath);
        } catch (e) {
          console.error('[Kanban] Board folder migration failed:', e);
          new Notice('Kanban: Board folder migration failed' + (e instanceof Error ? ': ' + e.message : ''));
        }
        if (view.isPrimary) {
          this.getStateManager(view.file).forceRefresh();
        }
      }, 500);
    } else if (view.isPrimary) {
      this.getStateManager(view.file).softRefresh();
    }
  }

  mount(win: Window) {
    if (this.windowRegistry.has(win)) {
      return;
    }

    const el = win.document.body.createDiv();

    this.windowRegistry.set(win, {
      viewMap: new Map(),
      viewStateReceivers: [],
      appRoot: el,
    });

    render(createApp(win, this), el);
    bindCardRefClicks(this, win);
    bindPhoneKeyboard(this, win);
  }

  unmount(win: Window) {
    if (!this.windowRegistry.has(win)) {
      return;
    }

    const reg = this.windowRegistry.get(win);

    for (const view of reg.viewMap.values()) {
      this.removeView(view);
    }

    unmountComponentAtNode(reg.appRoot);

    reg.appRoot.remove();
    reg.viewMap.clear();
    reg.viewStateReceivers.length = 0;
    reg.appRoot = null;

    this.windowRegistry.delete(win);
  }

  async setMarkdownView(leaf: WorkspaceLeaf, focus: boolean = true) {
    await leaf.setViewState(
      {
        type: 'markdown',
        state: leaf.view.getState(),
        popstate: true,
      } as ViewState,
      { focus }
    );
  }

  async setKanbanView(leaf: WorkspaceLeaf) {
    await leaf.setViewState({
      type: kanbanViewType,
      state: leaf.view.getState(),
      popstate: true,
    } as ViewState);
  }

  async promptNewKanbanName(): Promise<string | null> {
    return new Promise((resolve) => {
      const modal = new NewKanbanModal(this.app, t('Untitled Kanban'), (value) => resolve(value));
      modal.open();
    });
  }

  async newKanban(folder?: TFolder) {
    const targetFolder = folder
      ? folder
      : this.app.fileManager.getNewFileParent(this.app.workspace.getActiveFile()?.path || '');

    try {
      const requestedName = await this.promptNewKanbanName();
      if (requestedName === null) return;
      const name = requestedName.trim() || t('Untitled Kanban');

      const kanban = await this.app.fileManager.createNewMarkdownFile(
        targetFolder,
        name
      );

      await this.app.vault.modify(kanban, basicFrontmatter);

      const parentPath = parentDirPath(kanban);
      const folderPath = parentPath ? `${parentPath}/${kanban.basename}_folder` : `${kanban.basename}_folder`;
      if (!this.app.vault.getAbstractFileByPath(folderPath)) {
        await this.app.vault.createFolder(folderPath);
      }
      const tagsFolderPath = `${folderPath}/tags`;
      if (!this.app.vault.getAbstractFileByPath(tagsFolderPath)) {
        await this.app.vault.createFolder(tagsFolderPath);
      }
      await this.app.workspace.getLeaf().setViewState({
        type: kanbanViewType,
        state: { file: kanban.path },
      });
    } catch (e) {
      console.error('Error creating kanban board:', e);
      new Notice('Kanban: Error creating board' + (e instanceof Error ? ': ' + e.message : ''));
    }
  }

  private addOpenAsKanbanMenuItem(menu: Menu, leaf: WorkspaceLeaf, file: TFile) {
    menu.addItem((item) => {
      item
        .setTitle(t('Open as kanban board'))
        .setIcon(kanbanIcon)
        .setSection('pane')
        .onClick(() => {
          this.kanbanFileModes[leaf.id || file.path] = kanbanViewType;
          this.setKanbanView(leaf);
        });
    });
  }

  registerEvents() {
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file, source, leaf) => {
        if (source === 'link-context-menu') return;

        const fileIsFile = file instanceof TFile;
        const fileIsFolder = file instanceof TFolder;
        const leafIsMarkdown = leaf?.view instanceof MarkdownView;
        const leafIsKanban = leaf?.view instanceof KanbanView;

        // Add a menu item to the folder context menu to create a board
        if (fileIsFolder) {
          if (this.team?.isConfigured) {
            menu.addItem((item) => {
              item
                .setSection('action-primary')
                .setTitle(t('New team board'))
                .setIcon('lucide-users')
                .onClick(() => this.team.createTeamBoard(file));
            });
          }
          return;
        }

        if (
          !Platform.isMobile &&
          fileIsFile &&
          leaf &&
          source === 'sidebar-context-menu' &&
          hasFrontmatterKey(this.app, file)
        ) {
          const views = this.getKanbanViews(getParentWindow(leaf.view.containerEl));
          let haveKanbanView = false;

          for (const view of views) {
            if (view.file === file) {
              view.onPaneMenu(menu, 'more-options', false);
              haveKanbanView = true;
              break;
            }
          }

          if (!haveKanbanView) {
            this.addOpenAsKanbanMenuItem(menu, leaf, file as TFile);
            return;
          }
        }

        if (
          leafIsMarkdown &&
          fileIsFile &&
          ['more-options', 'pane-more-options', 'tab-header'].includes(source) &&
          hasFrontmatterKey(this.app, file)
        ) {
          this.addOpenAsKanbanMenuItem(menu, leaf, file as TFile);
        }

        if (fileIsFile && leafIsKanban) {
          if (['pane-more-options', 'tab-header'].includes(source)) {
            menu.addItem((item) => {
              item
                .setTitle(t('Open as markdown'))
                .setIcon(kanbanIcon)
                .setSection('pane')
                .onClick(() => {
                  this.kanbanFileModes[leaf.id || file.path] = 'markdown';
                  this.setMarkdownView(leaf);
                });
            });
          }

          if (Platform.isMobile) {
            const stateManager = this.stateManagers.get(file);
            const kanbanView = leaf.view as KanbanView;
            const boardView =
              kanbanView.viewSettings[frontmatterKey] || stateManager.getSetting(frontmatterKey);

            menu
              .addItem((item) => {
                item
                  .setTitle(t('Archive completed cards'))
                  .setIcon('lucide-archive')
                  .setSection('pane')
                  .onClick(() => {
                    stateManager.archiveCompletedCards();
                  });
              })
              .addItem((item) =>
                item
                  .setTitle(t('View as board'))
                  .setSection('pane')
                  .setIcon('lucide-trello')
                  .setChecked(boardView === 'basic' || boardView === 'board')
                  .onClick(() => kanbanView.setView('board'))
              )
              .addItem((item) =>
                item
                  .setTitle(t('View as table'))
                  .setSection('pane')
                  .setIcon('lucide-table')
                  .setChecked(boardView === 'table')
                  .onClick(() => kanbanView.setView('table'))
              )
              .addItem((item) =>
                item
                  .setTitle(t('View as list'))
                  .setSection('pane')
                  .setIcon('lucide-server')
                  .setChecked(boardView === 'list')
                  .onClick(() => kanbanView.setView('list'))
              )
              .addItem((item) =>
                item
                  .setTitle(t('Open board settings'))
                  .setSection('pane')
                  .setIcon('lucide-settings')
                  .onClick(() => kanbanView.getBoardSettings())
              );
          }
        }
      })
    );

    this.registerEvent(
      this.app.vault.on('rename', (file: TFile, oldPath: string) => {
        const kanbanLeaves = this.app.workspace.getLeavesOfType(kanbanViewType);

        kanbanLeaves.forEach((leaf: WorkspaceLeaf) => {
          (leaf.view as KanbanView).handleRename(file.path, oldPath);
        });
      })
    );

    const notifyFileChange = debounce(
      (file: TFile) => {
        this.stateManagers.forEach((manager) => {
          if (manager.file !== file) {
            manager.onFileMetadataChange();
          }
        });
      },
      2000,
      true
    );

    this.registerEvent(
      this.app.vault.on('modify', (file: TFile) => {
        if (file instanceof TFile) {
          notifyFileChange(file);
        }
      })
    );

    this.registerEvent(
      this.app.metadataCache.on('changed', (file: TFile) => {
        notifyFileChange(file);
      })
    );

    this.registerEvent(
      this.app.metadataCache.on('dataview:metadata-change', (_: unknown, file: TFile) => {
        notifyFileChange(file);
      })
    );

    this.registerEvent(
      this.app.metadataCache.on('dataview:api-ready', () => {
        this.stateManagers.forEach((manager) => {
          manager.forceRefresh();
        });
      })
    );

    this.app.workspace.registerHoverLinkSource(frontmatterKey, {
      display: 'Kanban',
      defaultMod: true,
    });
  }

  registerCommands() {
    this.addCommand({
      id: 'team-passwords',
      name: 'Passwords (team password vault)',
      checkCallback: (checking) => {
        const v = this.team?.vault;
        if (!v) return false;
        if (!checking) new VaultModal(this.app, this.team, v).open();
        return true;
      },
    });
    this.addCommand({
      id: 'team-notes-trash',
      name: 'Team notes: Trash (restore deleted shared notes)',
      checkCallback: (checking) => {
        const sync = this.team?.notes;
        if (!sync) return false;
        if (!checking) new NotesTrashModal(this.app, this.team, sync).open();
        return true;
      },
    });

    this.addCommand({
      id: 'team-notes-history',
      name: 'Team notes: Version history of this note',
      checkCallback: (checking) => {
        const sync = this.team?.notes;
        const file = this.app.workspace.getActiveFile();
        if (!sync || !file || !sync.docIdForPath(file.path) || file.extension === 'md' === false && file.extension !== 'canvas') return false;
        if (!checking) new NotesVersionsModal(this.app, this.team, sync, file).open();
        return true;
      },
    });

    this.addCommand({
      id: 'team-notes-sync',
      name: 'Team notes: Sync now',
      checkCallback: (checking) => {
        const sync = this.team?.notes;
        if (!sync) return false;
        if (!checking) void sync.fullSyncNow();
        return true;
      },
    });

    this.addCommand({
      id: 'create-new-team-board',
      name: t('Create new team board'),
      callback: () => this.team.createTeamBoard(),
    });

    this.addCommand({
      id: 'join-team-board',
      name: t('Open a team board'),
      callback: () => this.team.joinTeamBoard(),
    });

    this.addCommand({
      id: 'team-progress',
      name: 'Team progress (owner) / Trash',
      checkCallback: (checking) => {
        if (!this.team?.user) return false;
        if (!checking) this.team.openProgress();
        return true;
      },
    });

    this.addCommand({
      id: 'manage-team',
      name: 'Manage team (people and projects)',
      checkCallback: (checking) => {
        if (!this.team?.isHost) return false;
        if (!checking) this.team.openManageTeam();
        return true;
      },
    });

    this.addCommand({
      id: 'check-plugin-updates',
      name: t('Check for plugin updates'),
      callback: () => void this.updater.check(true),
    });

    this.addCommand({
      id: 'add-device',
      name: 'Add a device (sign in another phone or computer)',
      checkCallback: (checking) => {
        if (!this.team?.user) return false;
        if (!checking) this.team.openAddDevice();
        return true;
      },
    });

    this.addCommand({
      id: 'send-error-report',
      name: 'Send error report to the team server',
      callback: async () => {
        const n = this.errors?.pendingCount ?? 0;
        await this.errors?.flush();
        const left = this.errors?.pendingCount ?? 0;
        new Notice(
          n === 0
            ? 'Kanban: no unsent errors'
            : left === 0
              ? `Kanban: sent ${n} error report${n === 1 ? '' : 's'}`
              : `Kanban: could not reach the team server; ${left} report${left === 1 ? '' : 's'} will be sent later`
        );
      },
    });

    this.addCommand({
      id: 'refresh-team-boards',
      name: t('Refresh team boards'),
      callback: () => {
        this.team.syncs.forEach((s) => void s.load());
        this.team.mirrors.forEach((m) => m.requestRefresh(0));
      },
    });

    this.addCommand({
      id: 'archive-completed-cards',
      name: t('Archive completed cards in active board'),
      checkCallback: (checking) => {
        const activeView = this.app.workspace.getActiveViewOfType(KanbanView);

        if (!activeView) return false;
        if (checking) return true;

        this.stateManagers.get(activeView.file).archiveCompletedCards();
      },
    });

    this.addCommand({
      id: 'toggle-kanban-view',
      name: t('Toggle between Kanban and markdown mode'),
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();

        if (!activeFile) return false;

        const fileCache = this.app.metadataCache.getFileCache(activeFile);
        const fileIsKanban =
          !!fileCache?.frontmatter && !!fileCache.frontmatter[frontmatterKey] && !!fileCache.frontmatter[teamBoardIdKey];

        if (checking) {
          return fileIsKanban;
        }

        const activeView = this.app.workspace.getActiveViewOfType(KanbanView);

        if (activeView) {
          this.kanbanFileModes[activeView.leaf.id || activeFile.path] = 'markdown';
          this.setMarkdownView(activeView.leaf);
        } else if (fileIsKanban) {
          const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);

          if (activeView) {
            this.kanbanFileModes[activeView.leaf.id || activeFile.path] = kanbanViewType;
            this.setKanbanView(activeView.leaf);
          }
        }
      },
    });

    this.addCommand({
      id: 'view-board',
      name: t('View as board'),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(KanbanView);

        if (checking) {
          return view && view instanceof KanbanView;
        }

        if (view && view instanceof KanbanView) {
          view.setView('board');
        }
      },
    });

    this.addCommand({
      id: 'view-table',
      name: t('View as table'),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(KanbanView);

        if (checking) {
          return view && view instanceof KanbanView;
        }

        if (view && view instanceof KanbanView) {
          view.setView('table');
        }
      },
    });

    this.addCommand({
      id: 'view-list',
      name: t('View as list'),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(KanbanView);

        if (checking) {
          return view && view instanceof KanbanView;
        }

        if (view && view instanceof KanbanView) {
          view.setView('list');
        }
      },
    });

    this.addCommand({
      id: 'open-board-settings',
      name: t('Open board settings'),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(KanbanView);

        if (!view) return false;
        if (checking) return true;

        view.getBoardSettings();
      },
    });
  }

  registerMonkeyPatches() {
    const self = this;

    this.app.workspace.onLayoutReady(() => {
      this.register(
        around(this.app.commands, {
          executeCommand(next) {
            return function (command: { id: string }) {
              const view = self.app.workspace.getActiveViewOfType(KanbanView);

              if (view && command?.id) {
                view.emitter.emit('hotkey', { commandId: command.id });
              }

              return next.call(this, command);
            };
          },
        })
      );
    });

    this.register(
      around(this.app.workspace, {
        setActiveLeaf(next) {
          return function (...args) {
            next.apply(this, args);
            const view = this.getActiveViewOfType(KanbanView);
            if (view?.activeEditor) {
              this.activeEditor = view.activeEditor;
            }
          };
        },
      })
    );

    // Monkey patch WorkspaceLeaf to open Kanbans with KanbanView by default
    this.register(
      around(WorkspaceLeaf.prototype, {
        // Kanbans can be viewed as markdown or kanban, and we keep track of the mode
        // while the file is open. When the file closes, we no longer need to keep track of it.
        detach(next) {
          return function () {
            const state = this.view?.getState();

            if (state?.file && self.kanbanFileModes[this.id || state.file]) {
              delete self.kanbanFileModes[this.id || state.file];
            }

            return next.apply(this);
          };
        },

        setViewState(next) {
          return function (state: ViewState, ...rest: any[]) {
            const filePath = state.state?.file as string | undefined;
            if (
              // Don't force kanban mode during shutdown
              self._loaded &&
              // If we have a markdown file
              state.type === 'markdown' &&
              filePath &&
              // And the current mode of the file is not set to markdown
              self.kanbanFileModes[this.id || filePath] !== 'markdown'
            ) {
              // Then check for the kanban frontMatterKey
              const cache = self.app.metadataCache.getCache(filePath);

              // Only team boards open as boards; other kanban files stay plain notes.
              if (cache?.frontmatter && cache.frontmatter[frontmatterKey] && cache.frontmatter[teamBoardIdKey]) {
                // If we have it, force the view type to kanban
                const newState = {
                  ...state,
                  type: kanbanViewType,
                };

                self.kanbanFileModes[filePath] = kanbanViewType;

                return next.apply(this, [newState, ...rest]);
              }
            }

            return next.apply(this, [state, ...rest]);
          };
        },
      })
    );
  }
}
