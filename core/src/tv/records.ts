/**
 * The home's TVs: the list (LG TVs found on the network, paired once), names, pairing, and which open Plex player is which TV.
 */
import type { StateStore } from '../discovery/candidates.ts';
import { discoverLgTvs, LgTv, type FoundTv } from './lg.ts';
import { av1PreferInStep, lessonOf } from './av1lesson.ts';

export interface TvRecord {
  id: string;
  ip: string;
  name?: string;
  friendlyName?: string;
  model?: string;
  macs?: string[];
  clientKey?: string;
  playerId?: string;
  /** When a search last found it at another address than the saved one (the router gave it a new one). */
  ipChangedAt?: number;
  /**
   * Its saved address is now another TV's: a search found another TV of the list answering from it. Never connected
   * to (its key would go to that other TV) nor matched by address, until a search finds this TV again.
   */
  ipStale?: true;
}
/** What the last search for LG TVs saw, for the report (`tv.lgSearch`): which records it found, and which of them elsewhere. */
export interface LgSearchSeen {
  at: number;
  by: string;
  found: number;
  seen: string[];
  moved: string[];
}
export interface TvView {
  id: string;
  name: string;
  kind: 'lg' | 'plex';
  /** Plex is open on it right now. */
  open: boolean;
  /** Paired: can be turned on and Plex opened from here. */
  paired: boolean;
  canWake: boolean;
  model?: string;
  ip?: string;
  /** Pairing in progress (the TV shows "allow?"), or how the last try ended. */
  pairing?: { state: 'waiting' | 'failed'; error?: string };
  /** Whether it plays AV1 as it is, when that was learned (tv/av1lesson.ts); absent: not known. */
  av1?: 'no' | 'yes';
}
export type Player = { id: string; name: string; product: string; address?: string };

const KEY = 'tvs';
const NAMES = 'tv.playerNames';
export const shortPlayerName = (n: string) => n.replace(/\.[A-Z0-9]{4,}$/, '');
/** The user's name, else the TV's own ("[LG] Den TV" → "Den TV"). */
export const displayName = (tv: TvRecord) => tv.name || tv.friendlyName?.replace(/^\[LG\]\s*/i, '') || tv.model || tv.ip;

export const tvRecords = (state: StateStore) => state.get<TvRecord[]>(KEY) ?? [];
/** Saves the TV list, and in the same step brings the stored preference about AV1 in step with it (a link that moved can turn it on or off: tv/av1lesson.ts). */
export const save = (state: StateStore, list: TvRecord[]) => {
  state.set(KEY, list);
  av1PreferInStep(state);
};

/** The Plex player that is this LG TV: the one linked before, else one whose name has the TV's model. */
export function matchPlayer(tv: TvRecord, players: Player[], taken: Set<string> = new Set(), all: TvRecord[] = []): Player | null {
  if (tv.playerId) {
    const p = players.find((x) => x.id === tv.playerId);
    if (p && !taken.has(p.id)) return p;
  }
  const model = (tv.model ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (model.length < 5) return null;
  // Two TVs of the same model have Plex players with the same name: the name cannot tell which is
  // which (see resolvePlayerTv).
  if (sameModel(tv, all).length) return null;
  const hits = players.filter((p) => !taken.has(p.id) && /lg/i.test(`${p.product} ${p.name}`) && p.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(model));
  return hits.length === 1 ? hits[0] : null;
}

const normModel = (m?: string) => (m ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** No real model known (the network answer says only "LG Smart TV"): could be any model. */
export const vague = (m?: string) => normModel(m).length < 5 || /^(lg)?(smart)?(tv|webostv)$/.test(normModel(m));
/** Other TVs whose Plex player could have the same name (same model, or a model not known). */
export const sameModel = (tv: TvRecord, all: TvRecord[]) => all.filter((o) => o.id !== tv.id && (vague(o.model) || vague(tv.model) || normModel(o.model) === normModel(tv.model)));

/** This player is this TV's (and no other TV's). */
export function linkPlayer(state: StateStore, tvId: string, playerId: string) {
  const list = tvRecords(state);
  let changed = false;
  for (const t of list) {
    if (t.id === tvId && t.playerId !== playerId) (t.playerId = playerId), (changed = true);
    else if (t.id !== tvId && t.playerId === playerId) (delete t.playerId, (changed = true));
  }
  if (changed) save(state, list);
}

/** Every TV to show, linking open Plex players to known LG TVs. */
export function tvViews(state: StateStore, players: Player[]): TvView[] {
  // Where each player reaches the server (see playOnTv): learn it whenever it is listed with it.
  const addrs = state.get<Record<string, string>>('tv.serverAddresses') ?? {};
  const learned = players.filter((p) => p.address && !/^127\./.test(p.address) && addrs[p.id] !== p.address);
  if (learned.length) state.set('tv.serverAddresses', { ...addrs, ...Object.fromEntries(learned.map((p) => [p.id, p.address!])) });
  const list = tvRecords(state);
  const names = state.get<Record<string, string>>(NAMES) ?? {};
  const linked = new Set<string>();
  let changed = false;
  // One player linked to two TVs (an old mix-up between same-model TVs): unknown which is right —
  // forget it on both; it is linked again the next time it can be told (see resolvePlayerTv).
  const counts = new Map<string, number>();
  for (const t of list) if (t.playerId) counts.set(t.playerId, (counts.get(t.playerId) ?? 0) + 1);
  for (const t of list) if (t.playerId && (counts.get(t.playerId) ?? 0) > 1) (delete t.playerId, (changed = true));
  const views: TvView[] = list.map((tv) => {
    const p = matchPlayer(tv, players, linked, list);
    if (p) {
      linked.add(p.id);
      if (tv.playerId !== p.id) (tv.playerId = p.id), (changed = true);
    }
    return {
      id: `lg:${tv.id}`,
      name: displayName(tv),
      kind: 'lg',
      open: !!p,
      paired: !!tv.clientKey,
      canWake: !!tv.macs?.length,
      model: tv.model,
      ip: tv.ip,
      pairing: pairings.get(`lg:${tv.id}`),
      ...(lessonOf(state, tv.playerId) ? { av1: lessonOf(state, tv.playerId)! } : {}),
    };
  });
  if (changed) save(state, list);
  for (const p of players) if (!linked.has(p.id) && !list.some((t) => t.playerId === p.id)) views.push({ id: `plex:${p.id}`, name: names[p.id] || shortPlayerName(p.name), kind: 'plex', open: true, paired: false, canWake: false });
  return views;
}

/** Looks for LG TVs on the network and remembers them (address changes are picked up). */
export async function discoverTvs(state: StateStore, by = 'the TVs card'): Promise<number> {
  const since = Date.now();
  const found = await discoverLgTvs();
  keepFound(state, found, { add: true, at: Date.now(), since, by });
  return found.length;
}

/**
 * What a search for LG TVs answered, saved: each stored TV it found gets the address it answered from (and its
 * name and model as it says them). `add` (the TVs card, a pairing): a TV no record has is added, and one with an id
 * no record has at a stored address is taken for that record, as before. Without `add` (a search CineHarbor makes by
 * itself): only a record with the same id is changed. An empty answer changes no record (rule 6); it is noted as a
 * search that found nothing, for the report. `since`: when the search began; a record whose address changed after
 * that keeps it (the older answer does not undo the newer). A record the search did not find, whose address a TV it
 * did find answers from now, is marked stale (`ipStale`): that address is another TV's.
 */
export function keepFound(state: StateStore, found: FoundTv[], how: { add: boolean; at: number; by: string; since?: number }): void {
  const list = tvRecords(state);
  const seen: string[] = [];
  const moved: string[] = [];
  for (const f of found) {
    const old = list.find((t) => t.id === f.usn) ?? (how.add ? list.find((t) => t.ip === f.ip && !t.ipStale) : undefined);
    if (old) {
      if (how.since !== undefined && (old.ipChangedAt ?? 0) > how.since) continue;
      if (old.ip !== f.ip) (moved.push(old.id), (old.ipChangedAt = how.at));
      seen.push(old.id);
      Object.assign(old, { ip: f.ip, friendlyName: f.friendlyName ?? old.friendlyName, model: f.model ?? old.model });
      delete old.ipStale;
    } else if (how.add) list.push({ id: f.usn, ip: f.ip, friendlyName: f.friendlyName, model: f.model });
  }
  const answering = new Set(list.filter((t) => seen.includes(t.id)).map((t) => t.ip));
  for (const t of list) if (!seen.includes(t.id) && answering.has(t.ip)) t.ipStale = true;
  save(state, list);
  const note: LgSearchSeen = { at: how.at, by: how.by, found: found.length, seen, moved };
  state.set('tv.lgSearch', note);
}

export function renameTv(state: StateStore, viewId: string, name: string) {
  const clean = name.trim().slice(0, 40);
  if (viewId.startsWith('plex:')) {
    const names = state.get<Record<string, string>>(NAMES) ?? {};
    state.set(NAMES, { ...names, [viewId.slice(5)]: clean });
    return;
  }
  const list = tvRecords(state);
  const tv = list.find((t) => `lg:${t.id}` === viewId);
  if (tv) (tv.name = clean || undefined), save(state, list);
}

/** Pairings in progress or failed, shown in the TV list (the page does not have to stay open). */
const pairings = new Map<string, { state: 'waiting' | 'failed'; error?: string }>();

/**
 * Starts pairing in the background and returns at once: the TV shows "allow?" and the list shows
 * "waiting" until it is accepted (up to 2 minutes). `fresh`: forget the old pairing and ask again.
 */
export function startPairTv(state: StateStore, viewId: string, fresh = false, log: (m: string) => void = () => {}) {
  if (pairings.get(viewId)?.state === 'waiting') return;
  if (!tvRecords(state).some((t) => `lg:${t.id}` === viewId)) throw new Error('tv_unknown');
  pairings.set(viewId, { state: 'waiting' });
  pairTv(state, viewId, fresh).then(
    () => {
      pairings.delete(viewId);
      log(`TVs: paired ${viewId}`);
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      pairings.set(viewId, { state: 'failed', error: msg.split(/[: ]/)[0] });
      log(`TVs: pairing ${viewId} failed: ${msg}`);
    },
  );
}

/** Pairs with an LG TV: the TV asks "allow?" on screen; keeps the key, model and MAC. `search`: the look first. */
export async function pairTv(state: StateStore, viewId: string, fresh = false, search: (state: StateStore) => Promise<number> = (s) => discoverTvs(s, 'a pairing')): Promise<void> {
  if (!tvRecords(state).some((t) => `lg:${t.id}` === viewId)) throw new Error('tv_unknown');
  // The TV may have a new address since it was found: look again first.
  await search(state).catch(() => 0);
  const tv = tvRecords(state).find((t) => `lg:${t.id}` === viewId);
  if (!tv) throw new Error('tv_unknown');
  // Its saved address is another TV's now: "allow?" there would pair that other TV under this one's name.
  if (tv.ipStale) throw new Error('tv_unreachable: its address is now another TV\'s; it was not found at a new one');
  const c = new LgTv(tv.ip);
  try {
    await c.connect();
    const key = await c.register(fresh ? undefined : tv.clientKey, 120_000);
    const model = await c.model();
    const macs = await c.macs();
    // Saved on the list as it is after all the waits (rule 3): a name or an address saved meanwhile is kept.
    const list = tvRecords(state);
    const now = list.find((t) => `lg:${t.id}` === viewId);
    if (!now) throw new Error('tv_unknown');
    now.clientKey = key;
    now.model = model ?? now.model;
    if (macs.length) now.macs = macs;
    save(state, list);
  } finally {
    c.close();
  }
}

