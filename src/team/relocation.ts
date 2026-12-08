/**
 * Team servers a plugin may be moved to. A moved server answers with
 * { movedTo }, but the old one speaks plain HTTP, so anyone on the network
 * could fake that answer and collect tokens. Only follow moves to these.
 */
export const RELOCATION_TARGETS = [
  'https://kanban.warehause-ac.uz',
  'https://kanban.onecatalog.dev',
  'http://170.168.60.196:8787',
];

/** The allowed new server URL announced in a server response, or null. */
export function relocationTarget(json: unknown): string | null {
  const to = (json as { movedTo?: unknown } | null)?.movedTo;
  if (typeof to !== 'string') return null;
  const url = to.trim().replace(/\/+$/, '');
  return RELOCATION_TARGETS.includes(url) ? url : null;
}

/** Never follow a move from an https address to a plain http one. */
export function isDowngrade(from: string | null | undefined, to: string) {
  return /^https:/i.test(from || '') && !/^https:/i.test(to);
}

/**
 * Plain-HTTP addresses of a server that is also reachable over HTTPS (same process,
 * same keys). Plugins saved with the left address move themselves to the right one,
 * after checking it works. Add a line here for another server; nothing else is needed.
 */
export const HTTPS_MOVES: Record<string, string> = {
  'http://170.168.60.196:8787': 'https://kanban.warehause-ac.uz',
};

export function normalizeServerUrl(url: string | null | undefined) {
  return String(url || '')
    .trim()
    .replace(/\/+$/, '');
}

/** The https address to move to, when `url` is exactly a known plain address. */
export function httpsMoveTarget(
  url: string | null | undefined,
  moves = HTTPS_MOVES
): string | null {
  return moves[normalizeServerUrl(url)] ?? null;
}

export type GetJson = (url: string, token?: string) => Promise<{ status: number; json: any }>;

/**
 * Is it safe to switch to `to` right now? The new address must answer /api/health, must
 * not itself announce a move, and must accept this device's key as the same person.
 * Any doubt (network error, other answer) means "not now".
 */
export async function checkHttpsMove(
  to: string,
  token: string,
  userId: string,
  get: GetJson
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const health = await get(`${to}/api/health?t=${Date.now()}`);
    if (health.status !== 200 || health.json?.ok !== true)
      return { ok: false, reason: `health ${health.status}` };
    if (health.json?.movedTo) return { ok: false, reason: 'new address says it moved' };
    const me = await get(`${to}/api/me`, token);
    if (me.status !== 200) return { ok: false, reason: `key not accepted (${me.status})` };
    if (me.json?.user?.id !== userId)
      return { ok: false, reason: 'key belongs to someone else there' };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message || e) };
  }
}

/**
 * Local stores (shared-note drafts, password keys) are named after the server address.
 * After a move to the https address of the same server, keep using the stores named after
 * the old address, so nothing saved on this device goes missing.
 */
export interface StorageAlias {
  /** The address we moved to. */
  url: string;
  /** The address the local stores are named after. */
  storageUrl: string;
}

export function storageUrlFor(url: string, alias: StorageAlias | null): string {
  return alias && normalizeServerUrl(alias.url) === normalizeServerUrl(url)
    ? alias.storageUrl
    : url;
}
