import { Notice, requestUrl } from 'obsidian';
import type KanbanPlugin from 'src/main';
import { ReleaseRejected, fetchVerifiedRelease } from './releaseVerify';

const CHECK_EVERY_MS = 30 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 15 * 1000;

/** "2.10.0" > "2.9.3" */
export function isNewerVersion(remote: string, local: string) {
  const a = String(remote || '').split('.').map((n) => parseInt(n, 10) || 0);
  const b = String(local || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * Pulls new plugin builds from the team server (`/plugin/manifest.json`,
 * `/plugin/main.js`, `/plugin/styles.css`) and installs them into this
 * plugin's folder. The new code runs after the plugin is reloaded.
 */
export class PluginUpdater {
  plugin: KanbanPlugin;
  private timer: number | null = null;
  private firstTimer: number | null = null;
  private busy = false;
  private installedVersion: string | null = null;

  constructor(plugin: KanbanPlugin) {
    this.plugin = plugin;
  }

  start() {
    this.firstTimer = window.setTimeout(() => { void this.check(false); }, FIRST_CHECK_DELAY_MS);
    this.timer = window.setInterval(() => { void this.check(false); }, CHECK_EVERY_MS);
  }

  destroy() {
    if (this.firstTimer != null) window.clearTimeout(this.firstTimer);
    if (this.timer != null) window.clearInterval(this.timer);
    if (this.soonTimer != null) window.clearTimeout(this.soonTimer);
  }

  private soonTimer: number | null = null;

  /** Check shortly (used when the server announces a release or we reconnect). */
  checkSoon(delayMs = 0) {
    if (this.soonTimer != null) return;
    this.soonTimer = window.setTimeout(() => {
      this.soonTimer = null;
      void this.check(false);
    }, delayMs);
  }

  private get serverUrl() {
    return this.plugin.settings['team-server-url'] || null;
  }

  async check(manual: boolean) {
    if (this.busy) return;
    // Follow a server move before anything else (also when auto-update is off).
    await this.plugin.team?.checkRelocation();
    if (!manual && this.plugin.settings['team-auto-update'] === false) return;
    const base = this.serverUrl;
    if (!base) {
      if (manual) new Notice('Kanban: connect to a team server first (Settings → Mad Kanban → Team)');
      return;
    }
    this.busy = true;
    try {
      const res = await requestUrl({ url: `${base}/plugin/manifest.json?t=${Date.now()}`, throw: false });
      if (res.status !== 200) {
        if (manual) new Notice(`Kanban: no plugin release on the server (HTTP ${res.status})`);
        return;
      }
      const remote = res.json;
      const local = this.installedVersion || (await this.diskVersion()) || this.plugin.manifest.version;
      if (!remote?.version || remote.id !== this.plugin.manifest.id || !isNewerVersion(remote.version, local)) {
        if (manual) new Notice(`Kanban: you have the latest version (${local})`);
        return;
      }

      // Signed releases only: nothing is written until release.json's signature, every file's
      // hash, the plugin id and the version (never below what runs now) check out.
      const running = this.plugin.manifest.version;
      const { manifest: release, files } = await fetchVerifiedRelease({
        pluginId: this.plugin.manifest.id,
        currentVersion: isNewerVersion(local, running) ? local : running,
        fetchFile: async (name) => {
          const r = await requestUrl({ url: `${base}/plugin/${name}?v=${encodeURIComponent(remote.version)}`, throw: false });
          if (r.status !== 200) throw new Error(`download failed (${name}: HTTP ${r.status})`);
          return r.arrayBuffer;
        },
      });

      const dir = this.plugin.manifest.dir;
      const adapter = this.plugin.app.vault.adapter;
      await adapter.writeBinary(`${dir}/styles.css`, files['styles.css']);
      await adapter.writeBinary(`${dir}/main.js`, files['main.js']);
      await adapter.writeBinary(`${dir}/manifest.json`, files['manifest.json']);
      this.installedVersion = release.version;

      this.announce(release.version);
    } catch (e) {
      if (e instanceof ReleaseRejected) {
        // Keep the current version. Only the owner hears about it; teammates see nothing.
        console.warn(`[Kanban] update refused, keeping the current version: ${e.message}`);
        if (this.plugin.team?.isOwner) new Notice(`Mad Kanban: the update on the server was refused (${e.message}). Check the release.`, 15000);
        else if (manual) new Notice('Kanban: no update to install right now.');
      } else {
        console.error('[Kanban] plugin update failed', e);
        if (manual) new Notice(`Kanban: update failed (${e?.message || e})`);
      }
      this.plugin.reportWarning('update', e);
    } finally {
      this.busy = false;
    }
  }

  /** Version in manifest.json on disk; Obsidian keeps the old manifest in memory until restart. */
  private async diskVersion(): Promise<string | null> {
    try {
      const raw = await this.plugin.app.vault.adapter.read(`${this.plugin.manifest.dir}/manifest.json`);
      return JSON.parse(raw).version || null;
    } catch {
      return null;
    }
  }

  private announce(version: string) {
    const frag = document.createDocumentFragment();
    frag.createDiv({ text: `Mad Kanban was updated to ${version}.` });
    const link = frag.createEl('a', { text: 'Click here to reload it now', href: '#' });
    const notice = new Notice(frag, 0);
    link.addEventListener('click', (e) => {
      e.preventDefault();
      notice.hide();
      void this.reload();
    });
  }

  private async reload() {
    const plugins = (this.plugin.app as any).plugins;
    const id = this.plugin.manifest.id;
    await plugins.disablePlugin(id);
    try {
      await plugins.loadManifests?.();
    } catch {
      /* older Obsidian: version shows after restart */
    }
    await plugins.enablePlugin(id);
  }
}
