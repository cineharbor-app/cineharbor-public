import { trackersWithin } from './pause.ts';
import { fromSite, sitesLabel } from '../sites/index.ts';
import { ACTIVE, HAND_PICKS, RULE, handPickNoted, noSource, type Row, type Stuck } from './stuck.ts';
import { isEngineCategory } from './categories.ts';
import type { StartResult } from './qbittorrent.ts';

/**
 * The stuck limit: at most `LIMIT.most` downloads with no source try at once; the others wait their turn, stopped.
 *
 * Why (Nov 25–26): the engines' host hung twice after the owner switched from "Finish started only" to "Download
 * everything" and about 300 waiting downloads started. qBittorrent then had about 220 torrents trying: its queue keeps
 * 8 at once, but a slow torrent does not count (`dont_count_slow_torrents`), so every download with no source stayed
 * active, announcing and looking for peers through the VPN, and OrbStack's helper ran at 300–500 % with the swap
 * nearly full. Before the switch (downloads paused) no hang for two days. Not proven, the main suspect. The owner
 * approved (Nov 26): "the app pauses stuck downloads above a certain number and starts them again gradually".
 *
 * Which: the downloads of Home's "waiting for a source" group (engines/stuck.ts: trying, with no source, for an hour or
 * more) that this machine may stop: a film or an episode of the engines (`tv` / `movies`), never whole once (it seeds),
 * not a private site's by its own trackers (could not tell: not stopped), not a version the owner picked by hand (noted when he
 * picked it, or found so by a search job, or let through with "Download now"), not in a search for another version.
 * The others try as before and are not counted.
 *
 * Each round of the no-source machine (10 minutes, after its clocks moved on): over the limit, the ones that tried
 * longest are stopped; under it, the ones that waited longest start; and at most every 10 minutes, `LIMIT.swap` of the
 * ones trying change places with as many waiting (a turn), so each gets its chance to find a source. One that finds a
 * source gains a point, leaves the group and is never stopped by the limit again unless it is stuck again. While it
 * waits its turn its no-source clock runs on (the limit is our choice, not the download's fault: `advanceWatch` counts
 * it as trying with no source), so the automatic search for another version comes on time, and the dead-download
 * cleaner judges it as stalled (`triedAsStalled`).
 *
 * One owner (rule 2): `downloads.stuckLimit.held` lists exactly what this machine stopped, saved before the stop
 * (rule 1). It starts only those. One that somebody else started meanwhile (the owner's Resume does not: it leaves
 * these stopped, as it leaves "Finish started only"'s) is no longer the limit's; one that "Finish started only" now
 * holds is that mode's. Nothing is stopped or started while downloads are paused or the engines held.
 */

export const LIMIT_KEY = 'downloads.stuckLimit';

export const LIMIT = {
  /** At most this many of the limit's downloads with no source try at once (the owner, Nov 26: start with 30). */
  most: 30,
  /** At each turn, this many of the ones trying longest stop and as many of the ones waiting longest start. */
  swap: 10,
  /** A turn at most this often: the no-source round's 10 minutes, with a minute of room for the timer. */
  turnEveryMs: 9 * 60_000,
  /** State now: a download left stopped by the limit, or a stop or start of it not done, for longer than this is "!!". */
  lateMs: 30 * 60_000,
  /** Trackers questions in one round (most rows name their tracker and need none), each with its own limit. */
  asks: 40,
  askMs: 5_000,
  /** What all of one round's trackers questions may take together; the rows not asked are not the limit's this round. */
  askBudgetMs: 20_000,
} as const;

/**
 * One download the limit stopped. `at`: since when it waits its turn. `act`: a stop or a start saved and not yet seen
 * done (`actAt`: when it was saved); `why` of a start: its turn, or it left the group, or the limit was turned off.
 */
export type Held = { at: number; act?: 'stop' | 'start'; actAt?: number; why?: 'turn' | 'left' | 'off' };
export type LimitRecord = {
  held: Record<string, Held>;
  /** When the limit last started each download (its turn began), or saw it started by somebody else. */
  ran: Record<string, number>;
  lastTurn?: number;
  /** The last round: the group, how many of the limit's try, how many wait their turn, and a note when it did nothing. */
  last?: { at: number; stuck: number; trying: number; held: number; note?: string };
  /** qBittorrent's torrents by state at the last round (for the snapshot of a silence of the engines' host). */
  states?: { at: number; n: Record<string, number> };
};

type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
type Qbit = {
  torrents: () => Promise<unknown>;
  trackers: (hash: string) => Promise<string[]>;
  stopTorrents: (hashes: string[]) => Promise<unknown>;
  startTorrents: (hashes: string[]) => Promise<StartResult | void>;
};
type Arr = { get: <T>(path: string, ms?: number) => Promise<T> };
type Engines = { qbit: Qbit; sonarr: Arr; radarr: Arr };
type QueueRec = { downloadId?: string; movieId?: number; episodeId?: number; seriesId?: number };
type LRow = Row & { completion_on?: number };

export const readLimit = (s: Pick<Store, 'get'>): LimitRecord => ({ held: {}, ran: {}, ...(s.get<LimitRecord>(LIMIT_KEY) ?? {}) });

const STOPPED = /^(stopped|paused)(DL|UP)$/;
/** Neither stopped nor running: qBittorrent is checking, moving or getting it ready, or it is in error. Left as it is. */
const ASIDE = /^(checkingUP|checkingDL|checkingResumeData|moving|allocating|unknown|error|missingFiles)$/;
const short = (h: string) => h.slice(0, 8);
const inGroup = (w: Stuck['watch'][string] | undefined) => !!w && w.act && w.none && w.still >= RULE.shownAfterMs;

export class StuckLimit {
  now: () => number = () => Date.now();
  /** Whether a torrent is a version picked by hand, once that can no longer change (15 minutes after it was added). */
  private hand = new Map<string, boolean>();

  constructor(
    private state: Store,
    private on: () => boolean,
    /** Why nothing may be stopped or started now (downloads paused, engines held), or null. */
    private quiet: () => string | null,
    private log: (m: string) => void,
  ) {}

  private write(change: (l: LimitRecord) => LimitRecord) {
    this.state.set(LIMIT_KEY, change(readLimit(this.state)));
  }

  /**
   * One round, on qBittorrent's list just read by the no-source round (which moved the clocks on with it). The caller
   * runs it in its own single flight (one round at a time, rule 4).
   */
  async step(e: Engines, list: LRow[], now: number): Promise<void> {
    const n: Record<string, number> = {};
    for (const t of list) n[t.state] = (n[t.state] ?? 0) + 1;
    this.write((l) => ({ ...l, states: { at: now, n } }));
    const on = this.on();
    if (!on && !Object.keys(readLimit(this.state).held).length) return;
    const quiet = this.quiet();
    if (quiet) {
      this.note(now, `nothing stopped or started: ${quiet}`);
      return;
    }
    const s = this.stuck();
    const byHash = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
    const newOnly = this.state.get<{ held?: string[]; allow?: string[] }>('downloads.newOnly');
    const modeHeld = new Set(newOnly?.held ?? []);

    // What became of each download the limit stopped.
    const drop: string[] = [];
    const startedBy: string[] = [];
    const confirm: string[] = [];
    const stop: string[] = [];
    const start: { h: string; why: NonNullable<Held['why']> }[] = [];
    const waitingTurn: string[] = [];
    for (const [h, x] of Object.entries(readLimit(this.state).held)) {
      const t = byHash.get(h);
      // Gone from a list that answered (the round reads none that failed or came back empty): nothing to start.
      if (!t) {
        drop.push(h);
        continue;
      }
      // "Finish started only" holds it now: that mode starts it when it lets it through.
      if (modeHeld.has(h)) {
        drop.push(h);
        continue;
      }
      if (ASIDE.test(t.state)) continue;
      const stopped = STOPPED.test(t.state);
      const keep = on && t.progress < 1 && !(Number(t.completion_on) > 0) && !!s.watch[h];
      if (x.act === 'start') {
        if (stopped) start.push({ h, why: x.why ?? 'turn' });
        else drop.push(h);
        continue;
      }
      if (!keep) {
        // It left the group (whole, forgotten by the watch) or the limit was turned off: the limit started it.
        if (stopped) start.push({ h, why: on ? 'left' : 'off' });
        else drop.push(h);
        continue;
      }
      if (x.act === 'stop') {
        if (stopped) confirm.push(h);
        else stop.push(h);
        continue;
      }
      if (!stopped) {
        // Started by somebody else (the owner in qBittorrent, the cleaner's name fix): not the limit's any more.
        startedBy.push(h);
        continue;
      }
      waitingTurn.push(h);
    }
    if (drop.length || startedBy.length || confirm.length)
      this.write((l) => {
        const held = { ...l.held };
        for (const h of [...drop, ...startedBy]) delete held[h];
        for (const h of confirm) if (held[h]?.act === 'stop') held[h] = { at: held[h].at };
        const ran = { ...l.ran };
        for (const h of startedBy) ran[h] = now;
        return { ...l, held, ran };
      });
    if (startedBy.length) this.log(`Stuck limit: ${startedBy.length} download(s) it had stopped were started by something else; no longer its own`);

    if (on) {
      const L = readLimit(this.state);
      // The limit's downloads trying now with no source: the longest trying first.
      const busy = new Set(s.jobs.flatMap((j) => [...j.olds, ...(j.newHash ? [j.newHash] : [])]));
      const handDone = new Set(s.done.filter((d) => d.outcome === 'handPicked').flatMap((d) => d.olds));
      const allow = new Set(newOnly?.allow ?? []);
      const cands = list
        .filter((t) => {
          const h = t.hash.toLowerCase();
          return !L.held[h] && ACTIVE.test(t.state) && t.progress < 1 && !(Number(t.completion_on) > 0) && noSource(t) && inGroup(s.watch[h]) && isEngineCategory(t.category) && !busy.has(h) && !handDone.has(short(h)) && !allow.has(h);
        })
        .sort((a, b) => (L.ran[a.hash.toLowerCase()] ?? 0) - (L.ran[b.hash.toLowerCase()] ?? 0) || a.hash.localeCompare(b.hash));
      // Not a private site's by its own trackers; "could not tell" is not the limit's (rule 5).
      const mine: LRow[] = [];
      let asks = 0;
      const until = Date.now() + LIMIT.askBudgetMs;
      for (const t of cands) {
        if (!t.tracker && asks >= LIMIT.asks) continue;
        if (!t.tracker) asks++;
        const left = until - Date.now();
        if (left <= 0) continue;
        const own = await fromSite({ trackers: (h) => trackersWithin(e.qbit, h, Math.min(LIMIT.askMs, left)) }, t);
        if (own === false) mine.push(t);
      }
      const hand = await this.handPicks(e, mine, now);
      const trying = hand ? mine.filter((t) => !hand.has(t.hash.toLowerCase())) : mine;
      const queue = waitingTurn.filter((h) => !start.some((x) => x.h === h)).sort((a, b) => L.held[a].at - L.held[b].at || a.localeCompare(b));
      const toStop: string[] = [];
      const toStart: string[] = [];
      // A hand pick that cannot be told now (the queues did not answer): nothing new is stopped this round.
      if (hand) {
        if (trying.length > LIMIT.most) toStop.push(...trying.slice(0, trying.length - LIMIT.most).map((t) => t.hash.toLowerCase()));
        else toStart.push(...queue.slice(0, LIMIT.most - trying.length));
        if (now - (L.lastTurn ?? 0) >= LIMIT.turnEveryMs) {
          const restQ = queue.filter((h) => !toStart.includes(h));
          const restT = trying.map((t) => t.hash.toLowerCase()).filter((h) => !toStop.includes(h));
          const k = Math.min(LIMIT.swap, restQ.length, restT.length);
          toStop.push(...restT.slice(0, k));
          toStart.push(...restQ.slice(0, k));
        }
      } else toStart.push(...queue.slice(0, Math.max(0, LIMIT.most - trying.length)));
      stop.push(...toStop);
      start.push(...toStart.map((h) => ({ h, why: 'turn' as const })));
      if (toStop.length) this.write((l) => ({ ...l, lastTurn: now }));
      const tryingAfter = trying.length - toStop.length + toStart.length;
      // The group: the ones trying with no source (the watch moved on with this list) and the ones waiting their turn.
      const group = Object.entries(s.watch).filter(([h, w]) => inGroup(w) || L.held[h]).length;
      this.write((l) => ({ ...l, last: { at: now, stuck: group, trying: tryingAfter, held: Object.keys(L.held).length + toStop.length - toStart.length, ...(hand ? {} : { note: 'the queues did not answer: nothing new stopped' }) } }));
    } else this.note(now, 'turned off');

    await this.act(e, stop, start, now);
  }

  /** Saved first (rule 1), asked again (rule 3), then done; what qBittorrent refused stays saved for the next round. */
  private async act(e: Engines, stop: string[], start: { h: string; why: NonNullable<Held['why']> }[], now: number) {
    if (!stop.length && !start.length) return;
    // What is stopped is judged again on a fresh list: the questions above took seconds. Rule 6: no list, nothing done.
    if (stop.length) {
      const fresh = (await e.qbit.torrents().catch(() => null)) as LRow[] | null;
      if (!fresh?.length) return;
      const row = new Map(fresh.map((t) => [t.hash.toLowerCase(), t]));
      stop.splice(0, stop.length, ...stop.filter((h) => {
        const t = row.get(h);
        return !!t && t.progress < 1 && !STOPPED.test(t.state) && !ASIDE.test(t.state);
      }));
    }
    this.write((l) => {
      const held = { ...l.held };
      for (const h of stop) held[h] = { at: held[h]?.at ?? now, act: 'stop', actAt: held[h]?.actAt ?? now };
      for (const x of start) held[x.h] = { ...held[x.h], at: held[x.h]?.at ?? now, act: 'start', actAt: held[x.h]?.act === 'start' ? (held[x.h].actAt ?? now) : now, why: x.why };
      return { ...l, held };
    });
    // A pause or a hold that began meanwhile: what is saved is carried on after it.
    if (this.quiet()) return;
    if (stop.length) {
      const ok = await e.qbit.stopTorrents(stop).then(() => true, () => false);
      if (ok)
        this.write((l) => {
          const held = { ...l.held };
          for (const h of stop) if (held[h]?.act === 'stop') held[h] = { at: held[h].at };
          return { ...l, held };
        });
      else this.log(`Stuck limit: qBittorrent did not stop ${stop.length} download(s); asked again at the next round`);
    }
    if (start.length) {
      const hs = start.map((x) => x.h);
      // The start gate (docs 6.25) may hold some: those keep their saved start and are asked again at the next round.
      const r = await e.qbit.startTorrents(hs).then((x) => x ?? { done: hs, held: [] }, () => null);
      const ok = !!r;
      const done = new Set((r?.done ?? []).map((h) => h.toLowerCase()));
      if (r?.held.length) this.log(`Stuck limit: ${r.held.length} download(s) not started now (their disk: ${[...new Set(r.held.map((x) => x.why))].join(', ')}); asked again at the next round`);
      if (ok)
        this.write((l) => {
          const held = { ...l.held };
          const ran = { ...l.ran };
          for (const h of hs) if (held[h]?.act === 'start' && done.has(h.toLowerCase())) {
            delete held[h];
            ran[h] = now;
          }
          return { ...l, held, ran };
        });
      else this.log(`Stuck limit: qBittorrent did not start ${hs.length} download(s); asked again at the next round`);
    }
    const why = (w: string) => start.filter((x) => x.why === w).length;
    this.log(`Stuck limit: ${stop.length} download(s) with no source stopped to wait their turn, ${start.length} started (${why('turn')} for their turn${why('left') ? `, ${why('left')} no longer waiting for a source` : ''}${why('off') ? `, ${why('off')} because the limit is off` : ''})`);
    // `ran` keeps only what is still watched: the record does not grow for ever.
    const watched = this.stuck().watch;
    this.write((l) => ({ ...l, ran: Object.fromEntries(Object.entries(l.ran).filter(([h]) => watched[h])) }));
  }

  private note(now: number, note: string) {
    this.write((l) => ({ ...l, last: { ...(l.last ?? { stuck: 0, trying: 0 }), at: now, held: Object.keys(l.held).length, note } }));
  }

  private stuck(): Stuck {
    return { watch: {}, jobs: [], done: [], tried: {}, ours: [], ...(this.state.get<Stuck>('downloads.stuck') ?? {}) };
  }

  /**
   * The ones among `rows` that are versions the owner picked by hand (`handPickNoted`: a pick noted for its item within 15
   * minutes of its arrival). Known once 15 minutes have passed, so kept; the queues are read only for one not known yet.
   * Null: a queue did not answer, and it could not be told.
   */
  private async handPicks(e: Engines, rows: LRow[], now: number): Promise<Set<string> | null> {
    const out = new Set(rows.filter((t) => this.hand.get(t.hash.toLowerCase())).map((t) => t.hash.toLowerCase()));
    const unknown = rows.filter((t) => !this.hand.has(t.hash.toLowerCase()));
    if (!unknown.length) return out;
    const settled = (t: LRow) => now - (t.added_on ?? 0) * 1000 > 15 * 60_000;
    if (!(this.state.get<unknown[]>(HAND_PICKS) ?? []).length) {
      for (const t of unknown.filter(settled)) this.hand.set(t.hash.toLowerCase(), false);
      return out;
    }
    const [tv, movies] = await Promise.all([
      e.sonarr.get<{ records?: QueueRec[] }>('/queue?pageSize=1000', 120_000).catch(() => null),
      e.radarr.get<{ records?: QueueRec[] }>('/queue?pageSize=1000', 120_000).catch(() => null),
    ]);
    if (!Array.isArray(tv?.records) || !Array.isArray(movies?.records)) return null;
    const recs = [...tv!.records!, ...movies!.records!];
    for (const t of unknown) {
      const h = t.hash.toLowerCase();
      const is = handPickNoted(this.state, t, recs);
      if (is) out.add(h);
      // A pick is noted when it is made, before its torrent arrives: one added under 15 minutes ago may still turn out one.
      if (is || settled(t)) this.hand.set(h, is);
    }
    return out;
  }
}

/** The State now line (pure, from the stored record). `quiet`: downloads paused or the engines held now. */
export function limitStateLine(l: LimitRecord, d: { now: number; on: boolean; quiet: boolean }): { state: string; since?: string; detail?: string; broken: string[] } {
  const held = Object.entries(l.held);
  const last = l.last;
  const state = `${last?.stuck ?? 0} without a source · ${last?.trying ?? 0} trying · ${held.length} waiting their turn (at most ${LIMIT.most} at once)${d.on ? '' : ' · turned off'}`;
  const broken: string[] = [];
  if (!d.quiet) {
    for (const [h, x] of held) {
      if (!x.act || d.now - (x.actAt ?? x.at) <= LIMIT.lateMs) continue;
      const min = Math.round((d.now - (x.actAt ?? x.at)) / 60_000);
      if (x.act === 'start' && x.why !== 'turn') broken.push(`a download (${short(h)}) is stopped by the limit and no longer waiting for a source for ${min} minutes`);
      else broken.push(`a ${x.act} of a download (${short(h)}) by the limit has not been done for ${min} minutes`);
    }
    if (!d.on && held.length && d.now - (last?.at ?? 0) > LIMIT.lateMs) broken.push(`the stuck limit is turned off, and ${held.length} download(s) it stopped are still stopped (no round of it for ${Math.round((d.now - (last?.at ?? 0)) / 60_000)} minutes)`);
  }
  const detail = [
    l.lastTurn ? `last turn ${new Date(l.lastTurn).toISOString().slice(0, 16)}` : 'no turn yet',
    last ? `last round ${new Date(last.at).toISOString().slice(0, 16)}${last.note ? ` (${last.note})` : ''}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  return { state, detail, broken };
}

/** The report's lines (counts and hash beginnings only). */
export function limitReport(l: LimitRecord, d: { now: number; on: boolean }): string {
  const line = limitStateLine(l, { ...d, quiet: false });
  const held = Object.entries(l.held).sort((a, b) => a[1].at - b[1].at);
  return [
    `Stuck limit: at most ${LIMIT.most} of the downloads with no source try at once; at a turn (at most every ${Math.round(LIMIT.turnEveryMs / 60_000) + 1} minutes) ${LIMIT.swap} of the ones trying longest stop and as many of the ones waiting longest start. Never a ${sitesLabel()} torrent, a whole one, a hand pick or one in a search. ${d.on ? 'On' : 'Turned off'}.`,
    `Now: ${line.state}; ${line.detail}`,
    ...held.slice(0, 20).map(([h, x]) => `  ${short(h)} waiting since ${new Date(x.at).toISOString().slice(0, 16)}${x.act ? ` (${x.act} saved ${new Date(x.actAt ?? x.at).toISOString().slice(0, 16)}${x.why ? `, ${x.why}` : ''})` : ''}`),
    ...(held.length > 20 ? [`  … and ${held.length - 20} more`] : []),
  ].join('\n');
}

/** qBittorrent's torrents by state at the limit's last round, for the snapshot taken when the engines' host goes silent. */
export function torrentStatesLine(s: Pick<Store, 'get'>, now: number): string | null {
  const st = readLimit(s).states;
  if (!st) return null;
  const parts = Object.entries(st.n)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${v} ${k}`);
  return `qBittorrent's torrents at ${new Date(st.at).toISOString().slice(11, 16)} (${Math.round((now - st.at) / 60_000)} min before): ${parts.join(', ') || 'none'}`;
}
