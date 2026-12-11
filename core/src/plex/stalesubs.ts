/**
 * Plex's subtitle choice of a title pointing at a file that is gone (docs/STATE-MACHINES.md 8.20).
 *
 * 6 Dec 2026, the owner's Mac: a film failed to play on the LG TV and over Google Cast ("Playback Error"). Plex used the
 * owner's Hebrew subtitle (a file beside the film), decided to burn it in, then fetched `/library/streams/<id>` → 404
 * ("Failed to download sub-stream"): the file had been renamed or rewritten since (the subtitle engine, CineHarbor's
 * translations, readings and Hebrew marks). Plex keeps listing such a stream until the ITEM is read again
 * (`PUT /library/metadata/<key>/refresh`); a scan of its folder did not drop it (5 Dec, the flight copies, F19).
 *
 * What is done for one title (`mend`):
 * - the selected subtitle, when it is a file beside the video, is asked for (`served`): 404 means gone; any other
 *   failure tells nothing (rule 6);
 * - gone: saved first (rule 1, `plex.staleSubs`), then Plex asked to read the item again, and waited for (a limit,
 *   rule 7) until it no longer lists the dead stream;
 * - then, only while the choice is still the dead one (or none, after Plex dropped it with its stream), read again
 *   right before (rule 3), never while that title plays and never over a choice made since (rule 2): the subtitle of
 *   the same language is selected (the same forced and hearing-impaired flags first, then a file beside the video, then
 *   one with no title of its own: the plain `<video>.he.srt` CineHarbor keeps as the main Hebrew one; Plex's list
 *   carries no file name). None of that language: nothing is selected.
 *
 * Who asks: every play CineHarbor starts (`beforePlay`, a few seconds at most: the play goes on whatever happens),
 * the flight copies (offline/offline.ts, F20), the folders Plex was asked to scan after a subtitle file changed
 * (`wrote`, a saved line), and a look every hour at the titles on deck and the last ones played (`tick`).
 */
import { trackLanguage, type PlexClient } from './plex.ts';

export const STALE_KEY = 'plex.staleSubs';
/** One saved and not fixed for this long: State now marks it. */
export const STALE_LATE_MS = 24 * 3_600_000;
/**
 * The whole wait before a play for Plex to read the title again (the owner, 6 Dec 2026: a clear limit, the page saying
 * why it waits). Past it the play goes on with no subtitle chosen (`played_without`), never into a certain failure.
 */
export const PLAY_LIMIT_MS = 30_000;
const PLAY_POLL_MS = 1_000;
/** In the background: how long Plex's new read of the item is waited for. */
export const BG_LIMIT_MS = 60_000;
const BG_POLL_MS = 3_000;
/** Plex is asked to read an item again no more often than this for one dead stream. */
export const REFRESH_AGAIN_MS = 15 * 60_000;
/** The round: carries saved ones, the folders, and (soon after a start, then every few hours) the recent titles. */
export const TICK_MS = 2 * 60_000;
export const LOOK_EVERY_MS = 3 * 3_600_000;
/** A folder Plex was asked to scan is looked at this long after (its scan ended meanwhile). */
export const FOLDER_WAIT_MS = 3 * 60_000;
export const FOLDERS_PER_TICK = 10;
export const FOLDERS_MAX = 500;
/** The titles of one look: on deck and the last played. */
export const RECENT_MAX = 30;
const KEEP_RECENT = 10;

export type Lang = 'he' | 'en' | 'other' | 'unknown';
/** One subtitle stream of a part, as much as the choice needs. */
export interface SubInfo {
  id: number;
  lang: Lang;
  /** The language code Plex gives (only to tell two "other" languages apart). */
  code: string | null;
  forced: boolean;
  hi: boolean;
  /** A file beside the video (Plex serves it at `/library/streams/<id>`). */
  sidecar: boolean;
  /** No title of its own (the plain name, `<video>.he.srt`). */
  plain: boolean;
}
/** The first part of a title: the subtitle Plex uses for this account (null: none), and every subtitle stream. */
export interface ItemSubs {
  part: number;
  selected: number | null;
  subs: SubInfo[];
}

type PlexStream = { id?: unknown; streamType?: unknown; selected?: unknown; key?: unknown; forced?: unknown; hearingImpaired?: unknown; title?: unknown; languageCode?: unknown; languageTag?: unknown; language?: unknown };
const yes = (v: unknown) => v === true || v === 1 || v === '1';
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** A part of `/library/metadata/<key>` read as `ItemSubs`; null when it has no part. */
export function itemSubs(part: { id?: unknown; Stream?: PlexStream[] } | undefined): ItemSubs | null {
  if (!part || typeof part.id !== 'number') return null;
  const subs = (Array.isArray(part.Stream) ? part.Stream : []).filter((x) => x && Number(x.streamType) === 3 && typeof x.id === 'number');
  const chosen = subs.find((x) => yes(x.selected));
  return {
    part: part.id,
    selected: chosen ? (chosen.id as number) : null,
    subs: subs.map((x) => {
      const t = { languageCode: str(x.languageCode), languageTag: str(x.languageTag), language: str(x.language) };
      return {
        id: x.id as number,
        lang: trackLanguage(t),
        code: (t.languageCode ?? t.languageTag ?? '').toLowerCase().split(/[-_]/)[0] || null,
        forced: yes(x.forced) || /forced/i.test(str(x.title) ?? ''),
        hi: yes(x.hearingImpaired) || /\b(sdh|hi|cc)\b/i.test(str(x.title) ?? ''),
        sidecar: typeof x.key === 'string' && x.key.startsWith('/library/streams/'),
        plain: !str(x.title),
      };
    }),
  };
}

/** What is kept of a dead stream: enough to find its language again once Plex no longer lists it. */
export type DeadSub = Pick<SubInfo, 'lang' | 'code' | 'forced' | 'hi'>;
const sameLanguage = (a: DeadSub, b: DeadSub) => a.lang !== 'unknown' && a.lang === b.lang && (a.lang !== 'other' || (!!a.code && a.code === b.code));

/** The subtitles of the same language as `dead`, the best first (`mend` asks each in turn whether its file is there). */
export function sameLanguageSubs(dead: DeadSub & { id?: number }, subs: SubInfo[]): SubInfo[] {
  const rank = (s: SubInfo) => [Number(s.forced !== dead.forced), Number(s.hi !== dead.hi), Number(!s.sidecar), Number(!s.plain)];
  return subs
    .filter((s) => s.id !== dead.id && sameLanguage(dead, s))
    .map((s, i) => ({ s, i, r: rank(s) }))
    .sort((a, b) => a.r.reduce((acc, v, k) => acc || v - b.r[k], 0) || a.i - b.i)
    .map((x) => x.s);
}

/** Plex as `StaleSubs` asks it (wired in server.ts; each call has its own time limit there). */
export interface StalePlex {
  /** The title's first part; null: Plex has no such title; throws: Plex did not answer. */
  read: (ratingKey: string) => Promise<ItemSubs | null>;
  /** Whether Plex can still give a subtitle file: false only for 404; throws: not known. */
  served: (stream: number) => Promise<boolean>;
  /** Plex reads the item again (`PUT /library/metadata/<key>/refresh`). */
  refresh: (ratingKey: string) => Promise<void>;
  /** The part's chosen subtitle, as Plex's own apps set it. */
  select: (part: number, stream: number) => Promise<void>;
  /** Somebody watches this title now; null: not known. */
  watching: (ratingKey: string) => Promise<boolean | null>;
  /** The rating keys of the titles on deck and the last played (at most `RECENT_MAX`). */
  recent: () => Promise<string[]>;
  /** For each folder (a path on the Mac), the rating keys of the titles whose file is right in it. */
  inFolders: (folders: string[]) => Promise<Map<string, string[]>>;
}

export type MendBy = 'play' | 'look' | 'written' | 'flight';
/** A dead choice saved before anything is asked of Plex (rule 1). */
export interface StaleEntry extends DeadSub {
  ratingKey: string;
  part: number;
  dead: number;
  foundAt: number;
  by: MendBy;
  /** The choice is none because CineHarbor set it so (a flight copy's conversion): none is ours to replace. */
  noneOurs?: boolean;
  refreshedAt?: number;
  refreshes: number;
}
export interface StaleRecord {
  open: StaleEntry[];
  /** Found since `since`, and those no longer pointing at a gone file (fixed here, or by a choice made since). */
  found: number;
  fixed: number;
  since: number;
  /** The folders to look at (the subtitle files there changed), each from when. */
  folders: { folder: string; at: number }[];
  lastLook?: { at: number; titles: number; dead: number; unknown: number };
  /** The last outcomes, for the report: key, how, when, who asked. */
  recent?: { at: number; ratingKey: string; how: string; by: MendBy }[];
  /** How long Plex took to read one title again (ms; null: not within `limitMs`), the last ten: its real time on the Mac. */
  took?: { at: number; ms: number | null; limitMs: number; by: MendBy }[];
}

/**
 * `fine`: nothing dead. `unknown`: Plex did not answer (nothing known, nothing changed). `gone`: the title or its file
 * changed. `fixed`: the same language selected. `cleared`: none of that language, nothing selected. `left`: another
 * choice now (Plex's or the owner's), kept. `refreshed`: another subtitle file was dead, the item read again.
 * `late`: not done in time (kept, carried on). `watching`: that title plays (kept). `no_plex`: none connected.
 */
export type Outcome = 'fine' | 'unknown' | 'gone' | 'fixed' | 'cleared' | 'left' | 'refreshed' | 'late' | 'watching' | 'no_plex' | 'played_without';
const RESOLVED: Outcome[] = ['gone', 'fixed', 'cleared', 'left'];
export const resolved = (o: Outcome) => RESOLVED.includes(o);

export interface StaleDeps {
  get: <T>(key: string) => T | null;
  set: (key: string, value: unknown) => void;
  plex: () => StalePlex | null;
  /** The library may not be touched now (a move, a switch, Stop everything): the round waits. */
  held?: () => string | null;
  log: (m: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface MendOptions {
  by: MendBy;
  limitMs: number;
  pollMs?: number;
  /** Every file beside the video is asked for, not only the selected one (a play: CineHarbor's own players take any). */
  all?: boolean;
  /** A dead stream already known (a flight copy saved it, and set the choice to none). */
  seed?: Omit<StaleEntry, 'foundAt' | 'refreshes' | 'by' | 'ratingKey'>;
  /** Told once, when a gone file was found and Plex is waited for (the page says the subtitles are being fixed). */
  onWait?: () => void;
}

const blank = (now: number): StaleRecord => ({ open: [], found: 0, fixed: 0, since: now, folders: [] });

export class StaleSubs {
  /** The running one (server.ts); null in tests of other things: nothing is asked before a play then. */
  static instance: StaleSubs | null = null;
  private flights = new Map<string, Promise<Outcome>>();
  /** The streams found gone per title, this run (a play's read leaves them out). */
  private deadSeen = new Map<string, Set<number>>();
  /** The recent titles are looked at in the first round after a start, whatever the stored time says. */
  private lookedThisRun = false;
  private ticking: Promise<void> | null = null;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  constructor(private d: StaleDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms).unref?.()));
  }

  record(): StaleRecord {
    const r = this.d.get<StaleRecord>(STALE_KEY);
    return r ? { ...blank(this.now()), ...r } : blank(this.now());
  }
  private save(r: StaleRecord) {
    try {
      this.d.set(STALE_KEY, r);
    } catch {
      // Not saved: the next look finds the same dead stream again.
    }
  }
  private note(rk: string, how: Outcome, by: MendBy) {
    const r = this.record();
    r.recent = [{ at: this.now(), ratingKey: rk, how, by }, ...(r.recent ?? [])].slice(0, KEEP_RECENT);
    this.save(r);
  }
  private drop(rk: string, how: Outcome, by: MendBy) {
    const r = this.record();
    const had = r.open.some((x) => x.ratingKey === rk);
    r.open = r.open.filter((x) => x.ratingKey !== rk);
    if (had && resolved(how)) r.fixed++;
    this.save(r);
    this.note(rk, how, by);
  }

  /** One mend per title at a time (rule 4): a second ask joins the one on its way. */
  mend(ratingKey: string, o: MendOptions): Promise<Outcome> {
    const on = this.flights.get(ratingKey);
    if (on) {
      // Joined: the mend on its way is waiting for Plex, as far as the page is concerned.
      o.onWait?.();
      return on;
    }
    const p = this.run(ratingKey, o)
      .catch((err) => {
        this.d.log(`Plex subtitle choice: key ${ratingKey}: stopped (${err instanceof Error ? err.message : err})`);
        return 'unknown' as Outcome;
      })
      .finally(() => this.flights.delete(ratingKey));
    this.flights.set(ratingKey, p);
    return p;
  }

  private async run(rk: string, o: MendOptions): Promise<Outcome> {
    const p = this.d.plex();
    if (!p) return 'no_plex';
    const deadline = this.now() + o.limitMs;
    const read = () => p.read(rk).then((x) => x, () => undefined);
    const say = (m: string) => this.d.log(`Plex subtitle choice: key ${rk}: ${m}`);
    let it = await read();
    if (it === undefined) return 'unknown';
    if (it === null) {
      if (this.record().open.some((x) => x.ratingKey === rk)) this.drop(rk, 'gone', o.by);
      return 'gone';
    }
    let e = this.record().open.find((x) => x.ratingKey === rk);
    if (!e && o.seed) e = this.keep({ ...o.seed, ratingKey: rk, by: o.by });
    if (!e) {
      // Not known yet: is the selected subtitle's file there (and, for a play, every file beside the video)?
      const sel = it.subs.find((s) => s.id === it!.selected);
      const ask = o.all ? it.subs.filter((s) => s.sidecar) : sel?.sidecar ? [sel] : [];
      let unknown = false;
      const dead: SubInfo[] = [];
      for (const s of ask) {
        const ok = await p.served(s.id).catch(() => null);
        if (ok === null) unknown = true;
        else if (!ok) dead.push(s);
      }
      if (dead.length) this.deadSeen.set(rk, new Set([...(this.deadSeen.get(rk) ?? []), ...dead.map((x) => x.id)]));
      if (sel && dead.includes(sel)) {
        // Saved before Plex is asked anything more (rule 1).
        e = this.keep({ ratingKey: rk, part: it.part, dead: sel.id, lang: sel.lang, code: sel.code, forced: sel.forced, hi: sel.hi, by: o.by });
        say(`the chosen subtitle (stream ${sel.id}) has no file any more; Plex is asked to read the title again`);
      } else if (dead.length) {
        // Another file beside the video is gone: the list is read again (a player that takes it would fail), nothing chosen.
        if ((await p.watching(rk).catch(() => null)) !== false && o.by !== 'play') return 'watching';
        const done = await p.refresh(rk).then(() => true, () => false);
        say(done ? `${dead.length} subtitle file(s) Plex lists are gone; Plex was asked to read the title again` : 'Plex did not take the ask to read the title again');
        if (done) this.note(rk, 'refreshed', o.by);
        return done ? 'refreshed' : 'unknown';
      } else return unknown ? 'unknown' : 'fine';
    }
    if (it.part !== e.part) {
      say('its file changed since; nothing to choose');
      this.drop(rk, 'gone', o.by);
      return 'gone';
    }
    if (it.subs.some((s) => s.id === e!.dead)) {
      // Back (a file put back in its place): nothing to do.
      if ((await p.served(e.dead).catch(() => false)) === true) {
        say('the subtitle file is there again');
        this.drop(rk, 'left', o.by);
        return 'left';
      }
      if (o.by !== 'play' && (await p.watching(rk).catch(() => null)) !== false) return 'watching';
      this.deadSeen.set(rk, new Set([...(this.deadSeen.get(rk) ?? []), e.dead]));
      o.onWait?.();
      const r = this.record();
      const cur = r.open.find((x) => x.ratingKey === rk);
      let askedAt: number | null = null;
      if (cur && (!cur.refreshedAt || this.now() - cur.refreshedAt >= REFRESH_AGAIN_MS)) {
        // Saved before it is asked (rule 1): a restart does not ask again at once.
        cur.refreshedAt = this.now();
        cur.refreshes++;
        this.save(r);
        askedAt = this.now();
        if (!(await p.refresh(rk).then(() => true, () => false))) {
          say('Plex did not take the ask to read the title again; asked again later');
          return 'unknown';
        }
      }
      // Waited for, with a limit (rule 7): Plex reads the item in the background.
      let dropped = false;
      while (this.now() < deadline) {
        await this.sleep(Math.min(o.pollMs ?? (o.by === 'play' ? PLAY_POLL_MS : BG_POLL_MS), Math.max(1, deadline - this.now())));
        const x = await read();
        if (x === null) {
          this.drop(rk, 'gone', o.by);
          return 'gone';
        }
        if (x && !x.subs.some((s) => s.id === e!.dead)) {
          dropped = true;
          break;
        }
      }
      // Measured (the owner asked to learn the real time on the Mac): from this ask to the dead stream gone.
      if (askedAt !== null) this.measure(askedAt, dropped, o, say);
    }
    return this.choose(p, rk, e, o);
  }

  private measure(askedAt: number, dropped: boolean, o: MendOptions, say: (m: string) => void) {
    const ms = dropped ? this.now() - askedAt : null;
    const r = this.record();
    r.took = [{ at: this.now(), ms, limitMs: o.limitMs, by: o.by }, ...(r.took ?? [])].slice(0, KEEP_RECENT);
    this.save(r);
    say(ms !== null ? `Plex read the title again in ${(ms / 1000).toFixed(1)} s` : `Plex had not read the title again after ${Math.round(o.limitMs / 1000)} s`);
  }

  /** The streams found gone for this title in this run (a play's read leaves them out of what it picks from). */
  deadOf(ratingKey: string): Set<number> {
    return this.deadSeen.get(ratingKey) ?? new Set();
  }

  private keep(x: Omit<StaleEntry, 'foundAt' | 'refreshes'>): StaleEntry {
    const r = this.record();
    const e: StaleEntry = { ...x, foundAt: this.now(), refreshes: 0 };
    r.open = [...r.open.filter((y) => y.ratingKey !== x.ratingKey), e];
    r.found++;
    this.save(r);
    return e;
  }

  /** After Plex's new read (or past the wait): the same language, only where the dead choice (or none) is still there. */
  private async choose(p: StalePlex, rk: string, e: StaleEntry, o: MendOptions): Promise<Outcome> {
    const say = (m: string) => this.d.log(`Plex subtitle choice: key ${rk}: ${m}`);
    // The choice there now is ours to change only while it is the dead one, or none after Plex dropped the dead stream
    // with it (or none set by CineHarbor itself, a flight copy). Anything else was chosen since: kept (rule 2).
    const ours = (x: ItemSubs) => {
      const listed = x.subs.some((s) => s.id === e.dead);
      // `noneOurs` read from the store: a play may have set none since this mend began.
      const noneOurs = !!(this.record().open.find((y) => y.ratingKey === rk)?.noneOurs ?? e.noneOurs);
      return x.selected === e.dead || (x.selected === null && (!listed || noneOurs));
    };
    const it = await p.read(rk).catch(() => undefined);
    if (it === undefined) return 'unknown';
    if (it === null || it.part !== e.part) {
      this.drop(rk, 'gone', o.by);
      return 'gone';
    }
    if (!ours(it)) {
      say('another subtitle is chosen now; kept');
      this.drop(rk, 'left', o.by);
      return 'left';
    }
    if ((await p.watching(rk).catch(() => null)) !== false) return 'watching';
    const listed = it.subs.some((s) => s.id === e.dead);
    let pick: SubInfo | null = null;
    for (const s of sameLanguageSubs({ ...e, id: e.dead }, it.subs)) {
      if (!s.sidecar || (await p.served(s.id).catch(() => false))) {
        pick = s;
        break;
      }
    }
    if (!pick) {
      if (listed) {
        say(o.by === 'play' ? 'Plex has not read the title again yet, and lists no other subtitle of that language: the play goes on' : 'Plex still lists the gone file; asked again later');
        return 'late';
      }
      say('no subtitle of that language is left; none chosen');
      this.drop(rk, 'cleared', o.by);
      return 'cleared';
    }
    // Read again right before the change (rule 3).
    const now = await p.read(rk).catch(() => undefined);
    if (now === undefined) return 'unknown';
    if (now === null || now.part !== e.part) {
      this.drop(rk, 'gone', o.by);
      return 'gone';
    }
    if (!ours(now)) {
      say('another subtitle was chosen meanwhile; kept');
      this.drop(rk, 'left', o.by);
      return 'left';
    }
    if (!(await p.select(e.part, pick.id).then(() => true, () => false))) {
      say('Plex did not take the new choice; asked again later');
      return 'unknown';
    }
    say(`the subtitle of the same language selected (stream ${pick.id}${listed ? ', before Plex read the title again' : ''})`);
    this.drop(rk, 'fixed', o.by);
    return 'fixed';
  }

  /**
   * Right before a play CineHarbor starts: never throws, never stops the play. `onWait` is told at once when Plex is
   * waited for (the page says the subtitles are being fixed). Up to `PLAY_LIMIT_MS` (30 s) for Plex to read the title
   * again; past it the choice, still the dead one, is set to none for this play (saved first as ours, rule 1) rather
   * than play into a certain failure; the round puts the owner's language back once Plex has read the title and
   * nobody watches it, only while the choice is still none (rule 2).
   */
  async beforePlay(ratingKey: string, o: { log?: (m: string) => void; onWait?: () => void; limitMs?: number } = {}): Promise<Outcome> {
    const log = o.log ?? (() => {});
    const limit = o.limitMs ?? PLAY_LIMIT_MS;
    let timer: NodeJS.Timeout | undefined;
    // The mend's own limit ends its wait first; this timer is only the last net (a Plex call that hangs).
    const late = new Promise<Outcome>((r) => (timer = setTimeout(() => r('late'), limit + 15_000)));
    let got = await Promise.race([this.mend(ratingKey, { by: 'play', limitMs: Math.max(1_000, limit - 2_000), all: true, onWait: o.onWait }), late]).finally(() => clearTimeout(timer));
    if (got === 'late') got = await this.withoutForPlay(ratingKey).catch(() => 'late' as Outcome);
    if (got === 'fixed') log("Plex's subtitle choice pointed at a file that is gone: the same language is selected now");
    else if (got === 'cleared') log("Plex's subtitle choice pointed at a file that is gone, and no other of that language is left: none chosen");
    else if (got === 'refreshed') log('a subtitle file Plex listed is gone: Plex was asked to read the title again');
    else if (got === 'played_without') log("Plex had not read the title again in time: it plays with no subtitle; the owner's language comes back after");
    else if (got === 'late') log("Plex's subtitle choice points at a file that is gone and could not be changed: played anyway, mended after");
    return got;
  }

  /** Past the play's wait: none for this play, only while the choice is still the dead one (read again, rule 3). */
  private async withoutForPlay(rk: string): Promise<Outcome> {
    const p = this.d.plex();
    const e = this.record().open.find((x) => x.ratingKey === rk);
    if (!p || !e) return 'late';
    const it = await p.read(rk).catch(() => undefined);
    if (!it || it.part !== e.part || it.selected !== e.dead) return 'late';
    // Saved before it is set (rule 1): the none is ours, to be replaced by the same language later.
    const r = this.record();
    const cur = r.open.find((x) => x.ratingKey === rk);
    if (!cur) return 'late';
    cur.noneOurs = true;
    this.save(r);
    if (!(await p.select(e.part, 0).then(() => true, () => false))) return 'late';
    this.note(rk, 'played_without', 'play');
    return 'played_without';
  }

  /** A subtitle file in this folder (a path on the Mac) was written, renamed or removed: looked at once Plex scanned it. */
  wrote(folder: string) {
    const r = this.record();
    const at = this.now();
    r.folders = [...r.folders.filter((x) => x.folder !== folder), { folder, at }].slice(-FOLDERS_MAX);
    this.save(r);
  }

  /** The round: saved ones carried on, the folders due, and every hour the recent titles. One at a time (rule 4). */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.round()
      .catch((err) => this.d.log(`Plex subtitle choice: the round stopped (${err instanceof Error ? err.message : err})`))
      .finally(() => (this.ticking = null));
    return this.ticking;
  }

  private async round() {
    const p = this.d.plex();
    if (!p || this.d.held?.()) return;
    for (const e of this.record().open) await this.mend(e.ratingKey, { by: e.by === 'play' ? 'look' : e.by, limitMs: BG_LIMIT_MS });
    // The folders whose scan had time to end, a few per round: the titles in them, every file beside the video.
    const due = this.record().folders.filter((x) => this.now() - x.at >= FOLDER_WAIT_MS).slice(0, FOLDERS_PER_TICK);
    if (due.length) {
      const map = await p.inFolders(due.map((x) => x.folder)).catch(() => null);
      if (map) {
        for (const f of due) for (const rk of map.get(f.folder) ?? []) await this.mend(rk, { by: 'written', limitMs: BG_LIMIT_MS, all: true });
        // Read again (rule 3): a folder written down again meanwhile stays for its own time.
        const r = this.record();
        r.folders = r.folders.filter((x) => !due.some((d) => d.folder === x.folder && d.at === x.at));
        this.save(r);
      }
    }
    const last = this.record().lastLook?.at;
    if (this.lookedThisRun && last !== undefined && this.now() - last < LOOK_EVERY_MS) return;
    const keys = await p.recent().catch(() => null);
    if (!keys) return;
    let dead = 0;
    let unknown = 0;
    const list = [...new Set(keys)].slice(0, RECENT_MAX);
    for (const rk of list) {
      const before = this.record().found;
      const got = await this.mend(rk, { by: 'look', limitMs: BG_LIMIT_MS });
      if (this.record().found > before) dead++;
      if (got === 'unknown') unknown++;
    }
    const r = this.record();
    r.lastLook = { at: this.now(), titles: list.length, dead, unknown };
    this.save(r);
    this.lookedThisRun = true;
  }

  start(): () => void {
    const t = setInterval(() => void this.tick(), TICK_MS);
    t.unref?.();
    const first = setTimeout(() => void this.tick(), 90_000);
    first.unref?.();
    return () => {
      clearInterval(t);
      clearTimeout(first);
    };
  }
}

/** How long the films' and episodes' files of a library are kept for `inFolders` (one list for many folders). */
const FILES_KEPT_MS = 10 * 60_000;

/**
 * `StalePlex` over the owner's Plex on this Mac. Every call has its own limit (10 s; a library's list 60 s). Plex runs on
 * the Mac, so its paths are the Mac's paths.
 */
export function stalePlexOf(plex: PlexClient): StalePlex {
  type Part = NonNullable<Parameters<typeof itemSubs>[0]>;
  type Meta = { ratingKey?: unknown; type?: unknown };
  let files: { at: number; byFolder: Map<string, string[]> } | null = null;
  const keys = (r: { MediaContainer?: { Metadata?: Meta[] } } | null) => (r?.MediaContainer?.Metadata ?? []).filter((m) => m?.type === 'movie' || m?.type === 'episode').map((m) => String(m.ratingKey ?? '')).filter((k) => /^\d{1,12}$/.test(k));
  return {
    read: async (rk) => {
      const r = await plex.raw<{ MediaContainer?: { Metadata?: { Media?: { Part?: Part[] }[] }[] } }>(`/library/metadata/${encodeURIComponent(rk)}`).catch((err: unknown) => {
        if ((err as { status?: number })?.status === 404) return null;
        throw err;
      });
      if (r === null) return null;
      const m = r.MediaContainer?.Metadata?.[0];
      return m ? itemSubs(m.Media?.[0]?.Part?.[0]) : null;
    },
    served: (id) => plex.streamServed(id),
    refresh: (rk) => plex.refreshItem(rk),
    select: (part, id) => plex.setPartStreams(part, { subtitleStreamID: id }),
    watching: async (rk) => {
      // `raw` leaves out the flight copies' conversions and the report's probe: only somebody watching.
      const r = await plex.raw<{ MediaContainer?: { Metadata?: { ratingKey?: unknown }[] } }>('/status/sessions').catch(() => null);
      return r ? (r.MediaContainer?.Metadata ?? []).some((m) => String(m?.ratingKey) === rk) : null;
    },
    recent: async () => {
      const [deck, played] = await Promise.all([
        plex.raw<{ MediaContainer?: { Metadata?: Meta[] } }>('/hubs/continueWatching/items').catch(() => plex.raw<{ MediaContainer?: { Metadata?: Meta[] } }>('/library/onDeck')).catch(() => null),
        plex.raw<{ MediaContainer?: { Metadata?: Meta[] } }>(`/status/sessions/history/all?sort=viewedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=${RECENT_MAX}`).catch(() => null),
      ]);
      // Neither answered: nothing known (rule 6), the look is tried at the next round.
      if (!deck && !played) throw new Error('Plex did not answer');
      return [...new Set([...keys(deck), ...keys(played)])].slice(0, RECENT_MAX);
    },
    inFolders: async (folders) => {
      if (!files || Date.now() - files.at > FILES_KEPT_MS) {
        const byFolder = new Map<string, string[]>();
        for (const sec of await plex.sections()) {
          if (sec.type !== 'movie' && sec.type !== 'show') continue;
          for (const it of await plex.libraryFiles(sec.key, sec.type === 'movie' ? 1 : 4, 60_000)) {
            if (!it.ratingKey) continue;
            for (const m of it.Media ?? [])
              for (const p of m.Part ?? []) {
                if (!p.file) continue;
                const dir = p.file.slice(0, p.file.lastIndexOf('/'));
                const list = byFolder.get(dir) ?? [];
                if (!list.includes(it.ratingKey)) list.push(it.ratingKey);
                byFolder.set(dir, list);
              }
          }
        }
        files = { at: Date.now(), byFolder };
      }
      const got = files.byFolder;
      return new Map(folders.map((f) => [f, got.get(f.replace(/\/+$/, '')) ?? []]));
    },
  };
}

/** Before a play CineHarbor starts (tv/play.ts through `pickTracks`, Cast, AirPlay): nothing when none is running. */
export async function mendBeforePlay(ratingKey: string, o: { log?: (m: string) => void; onWait?: () => void; limitMs?: number } = {}): Promise<Outcome | null> {
  const s = StaleSubs.instance;
  if (!s) return null;
  return s.beforePlay(ratingKey, o).catch(() => null);
}

/** A play's `onWait` and `ended` told as its subtitles' steps (`fixing`, then `done` or `off`), only when it waited. */
export function subtitleSteps(step?: (s: 'fixing' | 'done' | 'off') => void): { onWait: () => void; ended: (how: Outcome | null) => void } {
  let waited = false;
  return {
    onWait: () => {
      if (!waited) step?.('fixing');
      waited = true;
    },
    ended: (how) => {
      if (how === 'played_without') step?.('off');
      else if (waited) step?.('done');
    },
  };
}

type MetaLike = { Media?: { Part?: { Stream?: { id?: unknown }[] }[] }[] };
/**
 * The title read for a play (Google Cast, AirPlay) only after its subtitle choice was mended, with every subtitle file
 * found gone left out of its streams: CineHarbor's own players pick a Hebrew file from that list, and Plex fails a
 * play on a file that is gone. Never fails the read.
 */
export async function readForPlay<T>(ratingKey: string, read: (ratingKey: string) => Promise<T>, o: { log?: (m: string) => void; onWait?: () => void; limitMs?: number; ended?: (how: Outcome | null) => void } = {}): Promise<T> {
  // (Awaited first: an optional call would skip its argument when nobody listens.)
  const how = await mendBeforePlay(ratingKey, o);
  o.ended?.(how);
  const got = await read(ratingKey);
  const dead = StaleSubs.instance?.deadOf(ratingKey);
  if (dead?.size && got && typeof got === 'object')
    for (const m of (got as MetaLike).Media ?? []) for (const part of m.Part ?? []) if (Array.isArray(part.Stream)) part.Stream = part.Stream.filter((x) => !(typeof x?.id === 'number' && dead.has(x.id)));
  return got;
}

const iso = (t: number) => new Date(t).toISOString();

/** State now's line: how many were found and fixed; `!!` for one found and not fixed for over a day. */
export function staleLine(r: StaleRecord | null, now: number): { machine: string; state: string; since?: string; detail?: string; broken: string[] } | null {
  if (!r || (!r.found && !r.open.length && !r.lastLook)) return null;
  const late = r.open.filter((e) => now - e.foundAt > STALE_LATE_MS);
  return {
    machine: 'Plex subtitle choices',
    state: `pointing at a gone file: ${r.found} (fixed ${r.fixed})${r.open.length ? `, ${r.open.length} still open` : ''}`,
    since: iso(r.since),
    detail: [r.lastLook ? `the last look at recent titles ${iso(r.lastLook.at)}: ${r.lastLook.titles} title(s), ${r.lastLook.dead} found, ${r.lastLook.unknown} not known` : 'no look at recent titles yet', r.folders.length ? `${r.folders.length} folder(s) to look at` : null].filter(Boolean).join('; '),
    broken: late.map((e) => `key ${e.ratingKey}: its subtitle choice has pointed at a gone file since ${iso(e.foundAt)} and could not be fixed`),
  };
}

/** The report's section: each still open, the last outcomes, the folders waiting. Rating keys only. */
export function staleSection(r: StaleRecord | null, now: number): string {
  if (!r) return '(nothing found yet)';
  const l = staleLine(r, now);
  return [
    l ? l.state : 'nothing found yet',
    l?.detail ?? '',
    r.took?.length ? `Plex's read of one title again took: ${r.took.map((x) => (x.ms !== null ? `${(x.ms / 1000).toFixed(1)} s` : `over ${Math.round(x.limitMs / 1000)} s`) + ` (${x.by})`).join(', ')}` : "Plex's read of one title again: not measured yet",
    'Open:',
    ...(r.open.length ? r.open.map((e) => `  key ${e.ratingKey}: stream ${e.dead} on part ${e.part} (${e.lang}${e.forced ? ', forced' : ''}${e.hi ? ', hearing impaired' : ''}), found ${iso(e.foundAt)} by ${e.by}, read again ${e.refreshes} time(s)${e.refreshedAt ? `, last ${iso(e.refreshedAt)}` : ''}`) : ['  (none)']),
    'Last outcomes:',
    ...(r.recent?.length ? r.recent.map((x) => `  ${iso(x.at)} key ${x.ratingKey}: ${x.how} (${x.by})`) : ['  (none)']),
  ]
    .filter((x) => x !== '')
    .join('\n');
}
