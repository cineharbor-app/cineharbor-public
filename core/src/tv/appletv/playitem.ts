/**
 * What Play on an Apple TV sends (A2), and what the report says about Plex's players on plex.tv.
 *
 * The first real tries (Nov 17, 14:04) opened another film once and Plex's home once. So the item is checked here
 * against this Mac's own Plex server: its key must be an item of this server, and the server id is compared with
 * this server's. The trace says both as yes or no with a length, never a value.
 */
import { addressForm } from './pairing.ts';

/** How the item sent was checked against this server: yes or no, and the lengths only (never the values). */
export interface PlayChecks {
  keyHere: boolean;
  keyLength: number;
  serverHere: boolean;
  serverLength: number;
}
type Plex = {
  machineId: () => Promise<string>;
  raw: <T>(path: string) => Promise<T>;
};
type Q = { kind?: unknown } & Record<string, unknown>;

/**
 * The item a title's page sends for Play, as the TV buttons' play resolves it: `key` (the item in Plex) or `q` (the
 * title's details, found by `link` in this server's library index). Answers the item with its checks, or why not.
 */
export async function resolvePlayItem(
  plex: Plex,
  body: unknown,
  link: (q: Q & { kind: 'movie' | 'episode' }) => Promise<{ key: string; server: string } | null>,
): Promise<{ ratingKey: string; server: string; kind: 'movie' | 'episode'; checks: PlayChecks } | { error: string }> {
  const b = (body ?? {}) as { key?: unknown; q?: Q };
  let key = typeof b.key === 'string' ? b.key : null;
  let server: string | null = null;
  const asked = b.q?.kind === 'movie' || b.q?.kind === 'episode' ? b.q.kind : null;
  if (b.q && asked) {
    const found = await link({ ...b.q, kind: asked }).catch(() => null);
    if (!found) return { error: 'not_in_plex' };
    key = found.key;
    server = found.server;
  }
  if (!key || !/^\d{1,12}$/.test(key)) return { error: 'bad_item' };
  const mid = await plex.machineId().catch(() => null);
  if (!mid) return { error: 'plex_unreachable' };
  server ??= mid;
  // The key must be an item of this server (rule 6: a server that did not answer has told nothing).
  const meta = await plex.raw<{ MediaContainer?: { Metadata?: { type?: string }[] } }>(`/library/metadata/${key}`).catch(() => undefined);
  if (meta === undefined) return { error: 'plex_unreachable' };
  const type = meta.MediaContainer?.Metadata?.[0]?.type;
  if (!type) return { error: 'not_in_plex' };
  const kind = asked ?? (type === 'movie' ? 'movie' : type === 'episode' ? 'episode' : null);
  if (!kind) return { error: 'bad_item' };
  return { ratingKey: key, server, kind, checks: { keyHere: true, keyLength: key.length, serverHere: server === mid, serverLength: server.length } };
}

/** One device of the account as plex.tv's resources list it (only what the report reads). */
export interface PlexResource {
  name?: string;
  product?: string;
  platform?: string;
  provides?: string;
  presence?: boolean;
  owned?: boolean;
  clientIdentifier?: string;
  connections?: { address?: string; local?: boolean; relay?: boolean; uri?: string }[];
}
/** Plex's own fixed words (a product, a platform, what it provides); anything else is not printed. */
const word = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9 ,()._-]{1,40}$/.test(v) ? v : '(not printed)');

/**
 * plex.tv's devices of the account, for the report: whether Plex for Apple TV is a player there ("provides
 * player") with a connection Core could reach. Product, platform, what it provides, whether it is online, and each
 * connection by kind and the form of its address: never a name, an id or an address.
 */
export function resourceLines(list: PlexResource[] | null): string[] {
  if (!list) return ["plex.tv's devices of this account: not known (plex.tv did not answer)"];
  return [
    `plex.tv's devices of this account: ${list.length}`,
    ...list.map((r) => {
      const conns = (r.connections ?? []).map((c) => `${c.relay ? 'relay' : c.local ? 'local' : 'remote'} ${addressForm(c.address)}`);
      return `  ${word(r.product)} / ${word(r.platform)} · provides ${word(r.provides)} · online: ${r.presence ? 'yes' : 'no'} · connections: ${conns.join(', ') || 'none'}`;
    }),
  ];
}
