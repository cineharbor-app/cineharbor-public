/**
 * An LG TV found again at its new address. A TV record's address is only the one the last search for LG TVs saw it
 * at; the home router can give the TV another one (DHCP) at any time, and then every connection to the saved address
 * finds nobody, or another TV, though the TV is on. So a connection that finds nobody there (or a TV that does not
 * know the kept key, or an address marked stale because another TV answers from it) runs one quick search (a few seconds,
 * within the caller's own limit), saves the address the TV answered from, found by its own id, and tries once more
 * there. One search at a time: callers at once share it (rule 4), and right after a search another caller reads what
 * it saved instead of searching again. A search that fails or finds nothing changes no record (rule 6).
 */
import type { StateStore } from '../discovery/candidates.ts';
import { discoverLgTvs, LgTv, type FoundTv } from './lg.ts';
import { keepFound, tvRecords, type LgSearchSeen, type TvRecord } from './records.ts';

/** The longest a search may hold up a caller (its answers come within 2.5 s, then 1 s for the TVs' descriptions). */
export const LG_SEARCH_MS = 4000;

/** Set by Core at start: the state store (null: no search, as in tests of other parts), the search, the log. */
export const lgAddress = {
  state: null as StateStore | null,
  search: (ms: number): Promise<FoundTv[]> => discoverLgTvs(ms, 1000),
  log: (_m: string): void => {},
  /** After a search, this long no other is made: the next caller reads what it saved. */
  quietMs: 30_000,
  /** A search not answered by then is let go, and what it finds later is dropped. */
  cutMs: LG_SEARCH_MS + 2000,
};

let flight: Promise<boolean> | null = null;
let lastEnd = 0;

function within<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<F>((r) => (timer = setTimeout(() => r(fallback), Math.max(0, ms))))]).finally(() => clearTimeout(timer));
}

/** The one search under way, or a new one. True when it answered (and what it found is saved). */
function searchShared(state: StateStore): Promise<boolean> {
  if (flight) return flight;
  const since = Date.now();
  let cut = false;
  let timer: NodeJS.Timeout | undefined;
  const run = lgAddress
    .search(2500)
    .then((found) => {
      // A search let go at its cut has told nothing: what it found late could undo a newer answer, so it is dropped.
      if (cut) return false;
      // Saved on the records as they are now, whatever happened while it searched (rule 3).
      keepFound(state, found, { add: false, at: Date.now(), since, by: 'a TV not reached' });
      return true;
    })
    .catch(() => false);
  // Bounded even if the search itself never ends (rule 7): the next caller may search again.
  const bound = new Promise<boolean>((r) => (timer = setTimeout(() => ((cut = true), r(false)), lgAddress.cutMs)));
  const mine: Promise<boolean> = Promise.race([run, bound]).finally(() => {
    clearTimeout(timer);
    if (flight === mine) flight = null;
    lastEnd = Date.now();
  });
  flight = mine;
  return mine;
}

const savedOf = (state: StateStore, id: string) => tvRecords(state).find((t) => t.id === id);
/** The record as saved now (rule 3), else the caller's copy. */
const freshOf = (tv: TvRecord) => (lgAddress.state ? savedOf(lgAddress.state, tv.id) : undefined) ?? tv;

/**
 * The TV's record at another address than the one just tried (`tv.ip`), when it has one now: saved meanwhile, or found
 * by a search made now (shared, `limitMs` at most). Null: not found elsewhere, the search failed, or no time.
 * `force`: search even within the quiet time after another (a TV just woken may only now answer, at a new address).
 */
export async function lgFindAgain(tv: TvRecord, limitMs: number, opts: { force?: boolean } = {}): Promise<TvRecord | null> {
  const state = lgAddress.state;
  if (!state || limitMs < 300) return null;
  const until = Date.now() + limitMs;
  const before = savedOf(state, tv.id);
  if (!before) return null;
  if (before.ip !== tv.ip && !before.ipStale) return before;
  if (opts.force && flight) await within(flight, Math.min(limitMs, LG_SEARCH_MS), false);
  if (opts.force || flight || Date.now() - lastEnd >= lgAddress.quietMs) await within(searchShared(state), Math.min(until - Date.now(), LG_SEARCH_MS), false);
  // Read again after the wait (rule 3): the record as it is now; a stale address is never one to try.
  const after = savedOf(state, tv.id);
  // Found again at the same address it was stale at: that address is its own again, and is tried.
  const cleared = !!before.ipStale && after?.ip === tv.ip;
  if (!after || after.ipStale || (after.ip === tv.ip && !cleared)) return null;
  lgAddress.log('LG TV: not reached at its saved address; found again at a new one, saved, and tried there');
  return after;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** What makes it worth looking for the TV elsewhere: nobody at the address, or a TV there that does not know the kept key (another TV). */
const elsewhere = (err: unknown) => /tv_unreachable|tv_pairing_refused/.test(String(err));

/** One try at the record's address: connected and registered with its own kept key, never waiting on "allow?". */
async function tryAt(tv: TvRecord, connectMs: number, registerMs: number, open: (ip: string) => LgTv): Promise<LgTv> {
  // A stale address is another TV's: this TV's key is never sent there.
  if (tv.ipStale) throw new Error("tv_unreachable: its saved address is another TV's now");
  if (!tv.clientKey) throw new Error('tv_not_paired');
  const c = open(tv.ip);
  try {
    await c.connect(connectMs);
    // A TV that answers the kept key with "allow?" does not know it: most likely another TV at this address (`promptIsRefusal`).
    await c.register(tv.clientKey, registerMs, true);
    return c;
  } catch (err) {
    c.close();
    throw err;
  }
}

/**
 * A connection to the paired TV, registered with its kept key, within `limitMs`: at its saved address (as saved now);
 * when nobody answers there, the address is stale, or the TV there refuses the key or asks "allow?" (another TV), and
 * the limit leaves room for a search (`search` not false), once more at the address a search finds it at now, with
 * that record's own key. Throws `tv_unreachable`, `tv_pairing_refused`, `tv_pairing_timeout` or `tv_not_paired`.
 */
export async function openLg(tv: TvRecord, limitMs: number, opts: { search?: boolean; registerMs?: number; open?: (ip: string) => LgTv } = {}): Promise<{ c: LgTv; tv: TvRecord }> {
  const open = opts.open ?? ((ip: string) => new LgTv(ip));
  const registerMs = opts.registerMs ?? 5000;
  const until = Date.now() + limitMs;
  const left = () => until - Date.now();
  // Room for the first try (wss, then ws: each this long at most), the search and a second try.
  const room = opts.search !== false && !!lgAddress.state && limitMs >= 7000;
  const cur = freshOf(tv);
  let first: unknown;
  try {
    const connectMs = room ? clamp((limitMs - LG_SEARCH_MS - 1500) / 2, 500, 2000) : clamp(limitMs / 2, 300, 4000);
    const c = await tryAt(cur, connectMs, clamp(room ? left() - LG_SEARCH_MS - 1500 : left(), 300, registerMs), open);
    return { c, tv: cur };
  } catch (err) {
    first = err;
  }
  if (!room || !elsewhere(first)) throw first;
  const moved = await lgFindAgain(cur, Math.min(LG_SEARCH_MS, left() - 1000));
  if (!moved || left() < 300) throw first;
  return { c: await tryAt(moved, clamp(left() / 2, 300, 4000), clamp(left(), 300, registerMs), open), tv: moved };
}

const at = (t: number) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/**
 * For the report: per LG TV record (by its place in the list, never its name or id), whether its saved address is the
 * one the last search found it at, in fixed words. Never an address.
 */
export function lgAddressLines(state: Pick<StateStore, 'get'>): string[] {
  const list = tvRecords(state as StateStore);
  const last = state.get<LgSearchSeen>('tv.lgSearch');
  const head = last ? `the last search for LG TVs (${last.by}): ${at(last.at)}, ${last.found} found` : 'the last search for LG TVs: no search yet';
  return [
    head,
    ...list.map((t, i) => {
      const word = t.ipStale
        ? "its saved address is another TV's now (stale): not used until a search finds it"
        : !last
          ? 'not checked (no search yet)'
        : last.moved.includes(t.id)
          ? `its saved address differs from the one it had: updated at ${at(last.at)}`
          : last.seen.includes(t.id)
            ? `its saved address is the same as found${t.ipChangedAt ? `; it last changed ${at(t.ipChangedAt)}` : ''}`
            : `not found in the last search${t.ipChangedAt ? `; it last changed ${at(t.ipChangedAt)}` : ''}`;
      return `LG TV ${i + 1} (${t.clientKey ? 'paired' : 'not paired'}): ${word}`;
    }),
  ];
}
