import { LOOK_MS } from './manualimport.ts';
import { sites } from '../sites/index.ts';
import { type BringRefusal, noteRefused, openBringOf, runIsOpen, seasonBringPlan, seasonConfirm, seasonRunAt, seasonRunOf, showRunOpen, type BringVia, type SeasonDeps } from './placeseason.ts';
import type { ArrClient } from './arr.ts';
import type { LibEpisode } from './shiftedseasons.ts';
import { packBrings, packCovers, packNothingMissing, type SeriesPackJob } from './seriespacks.ts';
import { chooseFreePacks, chooseShowPack, coveredBy, freeNoteOf, freeNoteSaved, freeRefusedWords, mostlyMissing, packsWords, refusedWords, showPackPays, SITE_TRIES, takeThatFits, type FreePackAsk, type FreePackNote, type SeasonPackNote, type ShowPackAsk, type ShowPackNote } from './packsfirst.ts';
import { firstThatFits, packChoices, type Release } from './seasonpacks.ts';
import { av1Preferred } from '../tv/av1lesson.ts';
import { movedLately } from '../system/movedlately.ts';
import { roomForGrab } from './roomcheck.ts';
import { diskOfContainerPath } from '../notify/imports.ts';

/**
 * "Bring it from the download" where the owner taps (Nov 29, the owner's 1993 show: three episodes "Missing" whose files
 * were in the season pack seeding in the download program; the pack's "Download" answered "already in the download
 * program", "Download all missing" only searched, and the way that brings them, inside the season's sheet, was never
 * shown there). The same machinery as the sheet (engines/placeseason.ts, a run with no file to move): an episode with no
 * file whose story is a whole file of a torrent still in the download program, named by its TITLE (never by its number),
 * brought in by the shows engine's import as Copy (a hard link: the torrent's files are never moved, renamed or
 * deleted, and a private site's torrent goes on seeding), with the episode named outright. Saved before it is sent, one
 * run per show at a time, followed by the season's tick, in the report and in State now.
 */

export type BringChoice = { episodeId: number; number: number; title: string | null; name: string; download: string | null; key: string };
/** A file of a download that names a missing episode but is not offered: the screen says why (`why`). */
export type BringRefusedChoice = { episodeId: number; number: number; name: string; why: BringRefusal };
export type BringPlanAnswer = { ok: true; season: number; offers: BringChoice[]; refused: BringRefusedChoice[]; placeFirst: boolean; onTheWay: number[] } | { ok: false; why: 'unknown' | 'no_files' };

/** The episodes of a season that can be brought from a download now (none while a run of the show is open). */
export async function bringPlan(deps: SeasonDeps, seriesId: number, season: number): Promise<BringPlanAnswer> {
  const last = seasonRunOf(deps.store, seriesId, season);
  const onTheWay = last && runIsOpen(last) ? (last.bring ?? []).filter((b) => !b.end).flatMap((b) => b.episodeIds) : [];
  const p = await seasonBringPlan(deps, seriesId, season);
  if (!p.ok) return p;
  if (showRunOpen(deps.store, seriesId)) {
    // One run per show: what could be brought now waits for the run on its way, and says so (Nov 29, 18:13: E16 on its way,
    // E07 and E20 of the same pack showed nothing at all). Not tappable; offered once that run ended.
    const coming = new Set(onTheWay);
    const waiting = p.ready.filter((b) => !coming.has(b.episode.id)).map((b) => ({ episode: b.episode, name: b.name, why: 'waiting_run' as const }));
    const all = [...waiting, ...p.refused.filter((x) => !coming.has(x.episode.id))];
    noteRefused(deps.store, seriesId, season, p.title, all, (deps.now ?? Date.now)());
    return { ok: true, season, offers: [], refused: all.map((x) => ({ episodeId: x.episode.id, number: x.episode.number, name: x.name, why: x.why })), placeFirst: false, onTheWay };
  }
  const offers = p.ready.map((b) => ({ episodeId: b.episode.id, number: b.episode.number, title: b.episode.title, name: b.name, download: b.download ?? null, key: b.key }));
  const refused = p.refused.map((x) => ({ episodeId: x.episode.id, number: x.episode.number, name: x.name, why: x.why }));
  return { ok: true, season, offers, refused, placeFirst: p.sending > 0, onTheWay };
}

export type BringAnswer = { ok: true; brought: number[]; already?: true } | { ok: false; why: string };
/** One ask per show at a time (two taps, two devices): the second is refused, never a second run. */
const asking = new Set<number>();

/**
 * Brings the asked episodes of a season (null: every one that can be). Only episodes the plan, read now, can bring;
 * `place_first` while files of the season would move (that is the sheet's, with the owner's OK); `none` when none of the
 * asked ones can be brought; `busy` while another run of the show is open.
 */
export async function bringEpisodes(deps: SeasonDeps, seriesId: number, season: number, episodeIds: number[] | null, via: BringVia): Promise<BringAnswer> {
  if (asking.has(seriesId)) return { ok: false, why: 'busy' };
  asking.add(seriesId);
  try {
    const last = seasonRunOf(deps.store, seriesId, season);
    if (last && runIsOpen(last)) {
      // The same ask again (a second tap, the answer lost): what is on its way already.
      const coming = new Set((last.bring ?? []).flatMap((b) => b.episodeIds));
      if (episodeIds?.length && episodeIds.every((id) => coming.has(id))) return { ok: true, brought: [...episodeIds].sort((a, b) => a - b), already: true };
      return { ok: false, why: 'busy' };
    }
    if (showRunOpen(deps.store, seriesId)) return { ok: false, why: 'busy' };
    const p = await seasonBringPlan(deps, seriesId, season);
    if (!p.ok) return p;
    const wanted = p.ready.filter((b) => !episodeIds || episodeIds.includes(b.episode.id));
    if (!wanted.length) {
      deps.log(`Bring from a download: ${p.title ?? seriesId} season ${season} - nothing of what was asked can be brought (${episodeIds ? episodeIds.join(', ') : 'all'})`);
      return { ok: false, why: 'none' };
    }
    if (p.sending) return { ok: false, why: 'place_first' };
    // The plan just made is used once more (the bring reads the episodes again right before its import); saved before
    // anything is sent (rule 1).
    const a = await seasonConfirm(deps, seriesId, season, [], [], wanted.map((b) => b.key), via, p.planned);
    if (!a.ok) return a;
    deps.log(`Bring from a download: ${p.title ?? seriesId} season ${season} - ${wanted.map((b) => `E${String(b.episode.number).padStart(2, '0')} from ${b.name}`).join(', ')} (asked from ${via})`);
    return { ok: true, brought: wanted.map((b) => b.episode.id).sort((x, y) => x - y), ...(a.already ? { already: true as const } : {}) };
  } finally {
    asking.delete(seriesId);
  }
}

/**
 * "Download all missing" / "Download season" (review of Nov 29): the request answers at once (rule 8); this job, saved
 * before anything is done (rule 1), first brings the missing episodes a download already here has (every season that can, one run
 * per show; an episode an open run of the show is bringing counts as brought), then searches only the others. The
 * episodes being brought are not followed meanwhile (the engine's RSS must not grab another copy of them); once their
 * run ended they are followed again, and those it could not bring are searched. Carried on by the tick after a restart.
 *
 * Phases: `planning` (what to bring) → `packs` (a whole-show pack first, engines/packsfirst.ts) → `searching` (follow;
 * each mostly-missing season's pack right away; search the rest) → `waiting` (the bring's run, and the whole-show pack) →
 * `done`.
 * A planning the engine never answers ends, after `PLAN_LIMIT_MS`, as the whole search of before (rule 7).
 */
export const BRING_SEARCH_KEY = 'bring.searches';
export type BringSearch = {
  seriesId: number;
  /** The season asked ("Download season"), or null for the whole show ("Download all missing"). */
  season: number | null;
  at: number;
  phase: 'planning' | 'packs' | 'searching' | 'waiting' | 'done';
  phaseAt: number;
  /** A long step's last progress (a season pack asked per season): State now counts from it. */
  stepAt?: number;
  /** A show just followed whole: its episodes may not be known yet, planning waits for them (`PLAN_LIMIT_MS` at most). */
  fresh?: true;
  // A private site's freeleech packs, asked first (engines/packsfirst.ts `chooseFreePacks`), are saved on the job under the
  // name the installed site gives that step (`freeNoteOf`).
  /** The whole-show pack decision (engines/packsfirst.ts); its episodes are kept from the search while it comes. */
  showPack?: ShowPackNote;
  /** The season packs tried right away, one season after another (saved after each: a restart goes on from there). */
  seasonPacks?: SeasonPackNote[];
  /** The episodes being brought from a download (not followed, never searched while they are). */
  brought: number[];
  /** The season run that brings them now (its season and start). */
  run?: { season: number; at: number };
  /**
   * The seasons still to bring after that run, one run at a time (Dec 3: the owner's show had a whole-series pack with the
   * missing episodes of eight seasons; one season was brought and the seven others searched anew). Their episodes are in
   * `brought` from the start: never searched nor followed while they wait for their turn.
   */
  next?: number[];
  /** The episodes earlier runs of this job brought into their episodes. */
  placed?: number[];
  /** Since when the next season's turn waits on the engine (silent, or at work): given up after `TURN_LIMIT_MS`. */
  turnSince?: number;
  /** What was searched: the other episodes (an empty list: none left), or null for the show's or season's whole search. */
  searched?: number[] | null;
  /** The episodes this job set as not followed and still owns (the owner's tap on one takes it over). */
  unfollowed?: number[];
  /** After the run: brought into their episodes, and those searched because they could not be. */
  after?: { placed: number[]; searched: number[] };
  why?: string;
  /**
   * A whole-show pack's own bring (its hash, lower case; Dec 3): its import left episodes out that its files hold. Only that
   * download's files are brought; nothing is searched, followed or unfollowed (the pack was the way to them, and the
   * owner's "Download all missing" stays his own). Started by itself once per pack (`startPackBrings`), or by the owner's tap.
   */
  pack?: string;
  /** A pack's bring: why its planning waits (the library or the engine refused for now), and since when it last asked. */
  waitWhy?: string;
  waitAt?: number;
  /** The owner's "Download all missing" / "Download season" tapped while a pack's bring of the show ran: started after it. */
  ownerAsked?: { season: number | null };
  /** A pack's bring: the rules it was planned under (`PACK_BRING_RULES`; none: 1, by the title only). */
  rules?: number;
};
/**
 * The pack's bring's rules: 1 matched a file by the title in its name only; 2 (Dec 6) also by its number where the season
 * has no titles, and into a season with no file. A pack whose bring found nothing under older rules is tried once more.
 */
export const PACK_BRING_RULES = 2;
/** `site`: a private site's free packs. */
export type BringSearchDeps = SeasonDeps & { engine: SeasonDeps['engine'] & Pick<ArrClient, 'put'>; showPacks?: ShowPackAsk; site?: FreePackAsk };
/** A planning step this long without an answer from the engine gives up the bring and searches everything. */
const PLAN_LIMIT_MS = 10 * 60_000;
/** A pack's bring refused for now (somebody watching, a disk away, the engine at work) asks again this often, a day at most. */
const PACK_AGAIN_MS = 10 * 60_000;
const PACK_LIMIT_MS = 24 * 3_600_000;
const STUCK_MS = 30 * 60_000;
const TURN_LIMIT_MS = 30 * 60_000;
const KEEP_MS = 7 * 86_400_000;
/** A whole-show pack still on its way after this long: the job lets go of its episodes (followed again, not searched). */
const SHOW_PACK_WAIT_MS = 7 * 86_400_000;
const jobs = (deps: { store: SeasonDeps['store'] }) => deps.store.get<BringSearch[]>(BRING_SEARCH_KEY) ?? [];
const jobOf = (deps: { store: SeasonDeps['store'] }, seriesId: number) => jobs(deps).find((j) => j.seriesId === seriesId && j.phase !== 'done') ?? null;
/** Writes one job back, re-reading the list first (rule 3); finished jobs kept a week for the report. */
function save(deps: BringSearchDeps, job: BringSearch) {
  const now = (deps.now ?? Date.now)();
  const others = jobs(deps).filter((j) => !(j.seriesId === job.seriesId && j.at === job.at) && (j.phase !== 'done' || now - j.phaseAt < KEEP_MS));
  deps.store.set(BRING_SEARCH_KEY, [...others, job]);
}
const stepping = new Set<number>();

/** The tap: saved, then carried on in the background. A job of the show still open: nothing more (`already`). */
export function startBringSearch(deps: BringSearchDeps, seriesId: number, season: number | null, o: { fresh?: boolean } = {}): { started: true; already?: true; done: Promise<void> } {
  const open = jobOf(deps, seriesId);
  // A pack's own bring of the show on its way: the owner's ask is saved on it (rule 1) and started once it ended.
  if (open?.pack && !open.ownerAsked) save(deps, Object.assign(open, { ownerAsked: { season } }));
  if (open) return { started: true, already: true, done: stepping.has(seriesId) ? Promise.resolve() : carryOn(deps, seriesId) };
  const now = (deps.now ?? Date.now)();
  save(deps, { seriesId, season, at: now, phase: 'planning', phaseAt: now, brought: [], ...(o.fresh ? { fresh: true as const } : {}) });
  return { started: true, done: carryOn(deps, seriesId) };
}

/**
 * A kept whole-show pack whose import left out episodes its files name (`told.lack`, engines/seriespacks.ts): its bring from
 * the download starts by itself, once per pack (its record is kept a week; then it is tried once more if still needed),
 * and only when no other job of the show is open. Read-only on the pack's job (that is the pack round's own value).
 */
export function startPackBrings(deps: BringSearchDeps): void {
  const now = (deps.now ?? Date.now)();
  for (const j of deps.store.get<SeriesPackJob[]>('packs.series') ?? []) {
    if (!j.kept || !j.hash || !j.told?.lack.length) continue;
    const h = j.hash.toLowerCase();
    // Once per pack; a bring that found nothing under older rules may find something now (once more, then never again).
    const again = (x: BringSearch) => x.phase === 'done' && x.why === 'nothing_ready' && (x.rules ?? 1) < PACK_BRING_RULES;
    const mine = jobs(deps).filter((x) => x.pack === h);
    if ((mine.length && !mine.every(again)) || jobOf(deps, j.seriesId)) continue;
    save(deps, { seriesId: j.seriesId, season: null, at: now, phase: 'planning', phaseAt: now, brought: [], pack: h, rules: PACK_BRING_RULES });
    deps.log(`Bring from a download: ${j.show} - the pack's import left ${j.told.lack.length} episode(s) out; what its own files hold is brought from it (a link; nothing searched): ${j.title}`);
  }
}

/** The owner's "Bring them from the download" on a kept pack's card: its bring again, now. */
export function startPackBring(deps: BringSearchDeps, hash: string): { ok: true; already?: true; done: Promise<void> } | { ok: false; why: 'gone' | 'none' | 'busy' } {
  const h = hash.toLowerCase();
  const j = (deps.store.get<SeriesPackJob[]>('packs.series') ?? []).find((x) => x.hash?.toLowerCase() === h);
  if (!j || !j.kept) return { ok: false, why: 'gone' };
  if (!j.told?.lack.length) return { ok: false, why: 'none' };
  const open = jobOf(deps, j.seriesId);
  if (open?.pack === h) return { ok: true, already: true, done: Promise.resolve() };
  if (open) return { ok: false, why: 'busy' };
  const now = (deps.now ?? Date.now)();
  save(deps, { seriesId: j.seriesId, season: null, at: now, phase: 'planning', phaseAt: now, brought: [], pack: h, rules: PACK_BRING_RULES });
  deps.log(`Bring from a download: ${j.show} - the owner asked to bring the pack's ${j.told.lack.length} missing episode(s) from it: ${j.title}`);
  return { ok: true, done: carryOn(deps, j.seriesId) };
}

/** Every open job carried one more time (after a restart, and while a bring's run is on its way). */
export async function bringSearchTick(deps: BringSearchDeps): Promise<void> {
  startPackBrings(deps);
  for (const j of jobs(deps).filter((x) => x.phase !== 'done')) await carryOn(deps, j.seriesId);
}

/** One job, as far as it can go now; one at a time per show. Never throws (a background promise). */
async function carryOn(deps: BringSearchDeps, seriesId: number): Promise<void> {
  if (stepping.has(seriesId)) return;
  stepping.add(seriesId);
  try {
    for (let i = 0; i < 4; i++) {
      const job = jobOf(deps, seriesId);
      if (!job) return;
      const before = job.phase;
      await step(deps, job);
      if (jobOf(deps, seriesId)?.phase === before) return; // waits for something: a later tick
    }
  } catch (err) {
    deps.log(`Bring from a download, then search: the step failed (${err instanceof Error ? err.message : String(err)}); tried again at the next tick`);
  } finally {
    stepping.delete(seriesId);
  }
}

type Ep = { id: number; seasonNumber: number; episodeNumber: number; episodeFileId?: number; hasFile?: boolean; monitored?: boolean; airDateUtc?: string | null };
async function step(deps: BringSearchDeps, job: BringSearch): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const e = deps.engine;
  const inScope = (x: Ep) => (job.season != null ? x.seasonNumber === job.season : x.seasonNumber > 0);
  const missing = (x: Ep) => inScope(x) && !x.episodeFileId && !x.hasFile && !!x.airDateUtc && Date.parse(x.airDateUtc) <= now;
  const set = (patch: Partial<BringSearch>) => save(deps, Object.assign(job, patch, { phaseAt: patch.phase ? now : job.phaseAt }));
  // Done, and the owner's own ask that waited for a pack's bring is started now (saved first, rule 1).
  const finish = (patch: Partial<BringSearch>) => {
    set({ phase: 'done', ...patch });
    if (job.ownerAsked) save(deps, { seriesId: job.seriesId, season: job.ownerAsked.season, at: now + 1, phase: 'planning', phaseAt: now, brought: [] });
  };
  if (job.phase === 'planning' && job.pack) return packPlanning(deps, job, now, set, finish, missing);
  if (job.phase === 'planning') {
    // A run of the show open (the sheet's files on their way, or a bring): its episodes may look missing for a moment, and
    // a search now could grab what it brings. Nothing is planned or searched until it ended (a later tick; review, Nov 29).
    if (openBringOf(deps.store, job.seriesId)) return;
    const eps = await e.get<Ep[]>(`/episode?seriesId=${job.seriesId}`).catch(() => null);
    // A show just followed: the engine fills its episodes in a little after (an empty list is not "nothing missing").
    if (!Array.isArray(eps) || (job.fresh && !eps.length)) {
      if (now - job.phaseAt > PLAN_LIMIT_MS && !openBringOf(deps.store, job.seriesId)) set({ phase: 'searching', brought: [], why: Array.isArray(eps) ? 'no_episodes_yet' : 'engine_silent' });
      return;
    }
    const seasons = [...new Set(eps.filter(missing).map((x) => x.seasonNumber))].sort((a, b) => a - b);
    // Every season planned first: what a download here has, in any season, is kept from the search.
    const ready: { s: number; p: Extract<Awaited<ReturnType<typeof seasonBringPlan>>, { ok: true }> }[] = [];
    for (const s of seasons) {
      const p = await seasonBringPlan(deps, job.seriesId, s);
      if (p.ok && p.ready.length && !p.sending) ready.push({ s, p });
    }
    for (let i = 0; i < ready.length; i++) {
      // A run that opened while the seasons were planned (rule 3) is waited for: a later tick plans again.
      if (openBringOf(deps.store, job.seriesId)) return;
      const { s, p } = ready[i];
      // Planned once, and that plan used for the run (it reads the episodes again right before its import).
      const a = await seasonConfirm(deps, job.seriesId, s, [], [], p.ready.map((b) => b.key), 'downloadAll', p.planned);
      const run = seasonRunOf(deps.store, job.seriesId, s);
      if (a.ok && run && runIsOpen(run)) {
        const later = ready.slice(i + 1);
        const waiting = later.flatMap((x) => x.p.ready.map((b) => b.episode.id));
        deps.log(`Bring from a download, then search: ${p.title ?? job.seriesId} season ${s} - ${p.ready.length} episode(s) brought from a download already here${later.length ? `; then season(s) ${later.map((x) => x.s).join(', ')} (${waiting.length} more), one at a time` : ''}; the others are searched`);
        set({ phase: 'packs', brought: [...(run.bring ?? []).filter((b) => !b.end).flatMap((b) => b.episodeIds), ...waiting], run: { season: s, at: run.at }, next: later.map((x) => x.s), placed: [] });
        return;
      }
      // Busy: a run that opened meanwhile is waited for (a later tick plans again); any other refusal: that season is not
      // brought (its episodes are searched), the next one is tried.
      if (openBringOf(deps.store, job.seriesId)) return;
      if (!a.ok) deps.log(`Bring from a download, then search: season ${s} not brought (${a.why}); searched instead`);
    }
    set({ phase: 'packs', brought: [] });
    return;
  }
  if (job.phase === 'packs') {
    // The private site's freeleech packs come first (the owner, 7 Dec 2026), then the public whole-show pack.
    if ((await freePackStep(deps, job, now, set)) === 'wait') return;
    return showPackStep(deps, job, now, set, missing, inScope);
  }
  if (job.phase === 'searching') {
    // Followed as "Download …" always did: the show and its season(s); the episodes, but not those being brought.
    const series = await e.get<{ monitored?: boolean; seasons?: { seasonNumber: number; monitored?: boolean }[] }>(`/series/${job.seriesId}`);
    series.monitored = true;
    series.seasons = series.seasons?.map((x) => ((job.season != null ? x.seasonNumber === job.season : x.seasonNumber > 0) ? { ...x, monitored: true } : x));
    await e.put(`/series/${job.seriesId}`, series);
    const all = await e.get<Ep[]>(`/episode?seriesId=${job.seriesId}`);
    const eps = all.filter(inScope);
    // Kept from the search: what a download already here brings, and what the whole-show pack brings.
    const brought = new Set([...job.brought, ...(job.showPack?.state === 'taken' ? (job.showPack.eps ?? []) : [])]);
    // What a pack of the private site already followed is bringing (the freeleech pack just taken, one taken by hand):
    // neither followed nor searched here, or the same episodes come twice. Its reservation unfollows them and gives them
    // back when the pack ends (the site's own reservations): nothing of that is done or undone here (rule 2).
    const packed = sitePackBrings(deps.store.get<SeriesPackJob[]>('packs.series') ?? [], job.seriesId);
    const held = new Set(eps.filter((x) => missing(x) && !brought.has(x.id) && packed(x.seasonNumber, x.episodeNumber)).map((x) => x.id));
    const follow = eps.filter((x) => !brought.has(x.id) && !held.has(x.id)).map((x) => x.id);
    if (follow.length) await e.put('/episode/monitor', { episodeIds: follow, monitored: true });
    if (brought.size) {
      // Written down first (rule 1): only what this job unfollows is followed again by it (rule 2).
      save(deps, Object.assign(job, { unfollowed: [...new Set([...(job.unfollowed ?? []), ...brought])] }));
      await e.put('/episode/monitor', { episodeIds: [...brought], monitored: false });
    }
    // Packs first, season by season (the owner, Dec 4): each fully aired, mostly-missing season gets its pack right away,
    // not only once its singles are stuck hours later.
    const mostly = mostlyMissing(all, brought, now, job.season);
    const took = await seasonPacksNow(deps, job, mostly);
    if (!brought.size && !held.size && !took.length && !mostly.length) {
      await e.post('/command', job.season != null ? { name: 'SeasonSearch', seriesId: job.seriesId, seasonNumber: job.season } : { name: 'SeriesSearch', seriesId: job.seriesId });
      set({ phase: 'done', searched: null });
      return;
    }
    const rest = eps.filter((x) => missing(x) && !brought.has(x.id) && !held.has(x.id) && !took.includes(x.seasonNumber)).map((x) => x.id);
    await searchRest(deps, job.seriesId, all, rest, now);
    set({ phase: brought.size ? 'waiting' : 'done', searched: rest });
    return;
  }
  if (job.phase === 'waiting') {
    const run = job.run ? seasonRunAt(deps.store, job.seriesId, job.run.season, job.run.at) : null;
    if (run && runIsOpen(run)) return;
    const placed = new Set([...(job.placed ?? []), ...(run?.bring ?? []).filter((b) => b.end === 'placed').flatMap((b) => b.episodeIds)]);
    // The next season's turn: planned again now (rule 3), only the episodes this job kept for it, one run per show.
    while (job.next?.length) {
      if (openBringOf(deps.store, job.seriesId)) return; // somebody's run of the show: its end is waited for
      const s = job.next[0];
      const p = await seasonBringPlan(deps, job.seriesId, s);
      // The engine silent or at work (its rescan after the run before, an import): asked again at a later tick, for a
      // while (rule 7; `turnSince` saved so a restart counts on); then that season is searched.
      const later = () => {
        if (!job.turnSince) set({ turnSince: now });
        return now - (job.turnSince ?? now) < TURN_LIMIT_MS;
      };
      if (!p.ok && p.why === 'unknown' && later()) return;
      const mine = new Set(job.brought);
      const want = p.ok && !p.sending ? p.ready.filter((b) => mine.has(b.episode.id) && (!job.pack || b.hash.toLowerCase() === job.pack)) : [];
      if (want.length) {
        const a = await seasonConfirm(deps, job.seriesId, s, [], [], want.map((b) => b.key), 'downloadAll', p.ok ? p.planned : undefined);
        const next = seasonRunOf(deps.store, job.seriesId, s);
        if (a.ok && next && runIsOpen(next)) {
          deps.log(`Bring from a download, then search: season ${s} - ${want.length} episode(s) brought from a download already here`);
          set({ phase: 'waiting', run: { season: s, at: next.at }, next: job.next.slice(1), placed: [...placed], turnSince: undefined });
          return;
        }
        if (openBringOf(deps.store, job.seriesId)) return;
        if (!a.ok && ['busy', 'engine_busy', 'unknown'].includes(a.why) && later()) return;
      }
      deps.log(`Bring from a download${job.pack ? ' (a pack)' : ', then search'}: season ${s} could not be brought now (${p.ok ? (p.sending ? 'files of the season would move first' : 'nothing ready') : p.why}); ${job.pack ? 'not brought' : 'its episodes are searched'}`);
      set({ next: job.next.slice(1), turnSince: undefined });
    }
    // The whole-show pack (packs first): its episodes stay out of the search until its job ended (imported, cancelled,
    // or kept with episodes left out), a week at most (rule 7).
    const sp = job.showPack;
    let handOver: { hash: string; lack: Set<string> } | null = null;
    if (sp?.state === 'taken' && !sp.ended) {
      const pj = (deps.store.get<SeriesPackJob[]>('packs.series') ?? []).find((x) => x.seriesId === job.seriesId && x.title === sp.title);
      if (pj && !pj.kept && now - sp.at < SHOW_PACK_WAIT_MS) return;
      const ended = !pj ? 'gone' : pj.kept ? 'kept' : 'late';
      deps.log(`Packs first: show ${job.seriesId} - the whole-show pack ${ended === 'gone' ? 'ended' : ended === 'kept' ? 'was kept with episodes left out' : 'is still on its way after a week; its episodes are followed again'}: ${sp.title}`);
      set({ showPack: { ...sp, ended } });
      if (ended === 'kept' && pj?.hash && pj.told?.lack.length) handOver = { hash: pj.hash.toLowerCase(), lack: new Set(pj.told.lack) };
    }
    // Read again (rule 3): one that got a file another way (`taken`) is not searched.
    const eps = await e.get<Ep[]>(`/episode?seriesId=${job.seriesId}`).catch(() => null);
    if (!Array.isArray(eps)) return;
    const packEps = new Set(sp?.state === 'taken' ? (sp.eps ?? []) : []);
    const key = (id: number) => { const x = eps.find((y) => y.id === id); return x ? `${x.seasonNumber}:${x.episodeNumber}` : ''; };
    const all = (job.unfollowed ?? []).filter((id) => job.brought.includes(id) || packEps.has(id));
    // A kept pack's episodes its files hold are its own bring's next (saved below): they stay unfollowed for it.
    const keptOut = handOver ? all.filter((id) => packEps.has(id) && handOver!.lack.has(key(id))) : [];
    const mine = all.filter((id) => !keptOut.includes(id));
    const noFile = (id: number) => { const x = eps.find((y) => y.id === id); return !!x && !x.episodeFileId && !x.hasFile; };
    // A pack still on its way after a week: its episodes are followed again, not searched (it may still bring them).
    const late = job.showPack?.ended === 'late' ? packEps : new Set<number>();
    const failed = mine.filter((id) => !placed.has(id) && noFile(id) && !late.has(id));
    // Followed again: only those this job unfollowed and nobody followed or stopped meanwhile (the owner's own tap on
    // one is his, `noteOwnerFollow`); of those, the ones still with no file are searched.
    if (mine.length) await e.put('/episode/monitor', { episodeIds: mine, monitored: true });
    if (failed.length) await searchRest(deps, job.seriesId, eps, failed, now);
    if (failed.length) deps.log(`Bring from a download, then search: ${failed.length} episode(s) could not be brought; searched now`);
    if (job.pack) deps.log(`Bring from a download (a pack): show ${job.seriesId} - ${job.brought.filter((id) => placed.has(id)).length} of ${job.brought.length} episode(s) brought into their episodes`);
    finish({ after: { placed: job.brought.filter((id) => placed.has(id)), searched: failed }, ...(keptOut.length ? { unfollowed: keptOut } : {}) });
    if (handOver && keptOut.length) {
      // Then the kept pack's own bring, and after it the owner's ask again (which follows and searches what is still
      // missing then: the pack's bring and then a search for the rest). Saved before anything of it runs (rule 1).
      save(deps, { seriesId: job.seriesId, season: null, at: now + 2, phase: 'planning', phaseAt: now, brought: [], pack: handOver.hash, ownerAsked: { season: job.season }, rules: PACK_BRING_RULES });
      deps.log(`Packs first: show ${job.seriesId} - ${keptOut.length} episode(s) the pack holds were left out by its import; brought from it next, then whatever is still missing is searched`);
    }
  }
}

/**
 * Packs first, the private site's freeleech packs before anything else (the owner, 7 Dec 2026: "if there are whole-series
 * or whole-season packs on the private site that are freeleech, prioritise them"): its own search of the show (the show page's,
 * namesakes left out), `chooseFreePacks` (freeleech, seeded, the show's quality, not AV1 where a TV cannot play it, not a
 * pack whose seasons miss nothing), a whole-series pack when the whole show was asked, else a season pack for each
 * mostly-missing season; each taken for "only the missing episodes" through the hand pick's own take (the site's own take: its
 * own limits, the pause, room on the show's disk, the site's seeding rules as for any private site pack). Saved as `taking`
 * with its name before each take (rule 1): a restart in between finds its pack job (taken) or not (not taken; never
 * taken twice on a guess). The site silent or nothing good: `none`, and the public packs go on as before (the seasons a
 * taken pack brings are `covered` there). Not connected: `skipped`.
 */
async function freePackStep(deps: BringSearchDeps, job: BringSearch, now: number, set: (p: Partial<BringSearch>) => void): Promise<'wait' | 'go'> {
  const f = freeNoteOf(job);
  if (f && f.state !== 'looking' && f.state !== 'taking') return 'go';
  const decide = (note: FreePackNote): 'go' => {
    if (note.state === 'taken' || note.state === 'none') deps.log(`Packs first: show ${job.seriesId} - freeleech on the private site: ${note.state === 'taken' ? `taken ${note.taken?.join(', ')}` : 'none'}${note.why ? ` (${note.why})` : ''}`);
    set(freeNoteSaved(note) as Partial<BringSearch>);
    return 'go';
  };
  const followed = () => deps.store.get<SeriesPackJob[]>('packs.series') ?? [];
  if (f?.state === 'taking') {
    const there = !!f.title && followed().some((x) => x.seriesId === job.seriesId && x.title === f.title);
    const taken = [...(f.taken ?? []), ...(there ? [f.title!] : [])];
    return decide({ at: f.at, state: taken.length ? 'taken' : 'none', taken, ...(there ? {} : { why: 'the take was cut by a restart' }) });
  }
  // Not connected, set up or paused for the private site: not asked, and nothing written (the report would say it for every job).
  if (!deps.site) return 'go';
  const e = deps.engine;
  // The engine silent: asked again at the next tick, then the public packs (rule 7).
  const later = (): 'wait' | 'go' => (now - job.phaseAt > PLAN_LIMIT_MS ? decide({ at: now, state: 'skipped', why: 'the shows engine did not answer' }) : 'wait');
  const eps = await e.get<Ep[]>(`/episode?seriesId=${job.seriesId}`).catch(() => null);
  if (!Array.isArray(eps)) return later();
  const seasons = mostlyMissing(eps, new Set(job.brought), now, job.season);
  if (!seasons.length) return decide({ at: now, state: 'skipped', why: 'no season mostly missing' });
  const series = await e.get<{ title?: string; year?: number; qualityProfileId?: number }>(`/series/${job.seriesId}`).catch(() => null);
  const profile = series?.qualityProfileId != null ? await e.get<{ items?: ProfileItem[] }>(`/qualityprofile/${series.qualityProfileId}`).catch(() => null) : null;
  const files = await e.get<{ quality?: { quality?: { resolution?: number } } }[]>(`/episodefile?seriesId=${job.seriesId}`).catch(() => null);
  if (!series?.title || !profile || !Array.isArray(files)) return later();
  set({ ...(freeNoteSaved({ at: now, state: 'looking' }) as Partial<BringSearch>), stepAt: now });
  let hits;
  try {
    hits = await deps.site.search(series.title, series.year);
  } catch (err) {
    return decide({ at: now, state: 'none', why: `the private site did not answer (${err instanceof Error ? err.message : String(err)})` });
  }
  const res = files.map((x) => x.quality?.quality?.resolution ?? 0);
  // The site's own rules for a release about this show, and its least seeders: the ask's, else the installed sites'.
  const ask = deps.site;
  const matchers = ask.about ? [ask.about] : (await Promise.all(sites().map((x) => x.packTitle?.()))).filter((m) => m !== undefined);
  const minSeeds = ask.minSeeds ?? Math.max(0, ...sites().map((x) => x.freeMinSeeds ?? 0));
  const c = chooseFreePacks(hits, {
    seasons,
    whole: job.season == null,
    allowed: allowedResolutions(profile.items ?? []),
    rank: rankedResolutions(profile.items ?? []),
    sdOk: res.length > 0 && res.every((r) => r > 0 && r <= 576),
    notAv1: av1Preferred(deps.store),
    covers: packCovers,
    haveAll: (name) => packNothingMissing(name, eps as never),
    about: (name) => matchers.some((m) => m(name, series.title!, series.year)),
    minSeeds,
  });
  const picks = c.whole ? [{ hit: c.whole, others: c.wholeOthers }] : c.perSeason;
  if (!picks.length) return decide({ at: now, state: 'none', why: freeRefusedWords(c.checked, c.refused) });
  const taken: string[] = [];
  let why: string | undefined;
  for (const { hit: h, others } of picks) {
    // Read again before each take (rule 3): a pack of these seasons followed meanwhile (the owner's own tap) is not doubled.
    const by = followed().find((x) => x.seriesId === job.seriesId && (x.title === h.name || others.some((o) => o.name === x.title)));
    if (by) continue;
    set({ ...(freeNoteSaved({ at: now, state: 'taking', title: h.name, taken: [...taken] }) as Partial<BringSearch>), stepAt: (deps.now ?? Date.now)() });
    try {
      // No room for the pick: the next good pack that is smaller (the intent is saved under each name before its take).
      const site = deps.site;
      const got = await takeThatFits(h, others, (x) => {
        if (x !== h) set({ ...(freeNoteSaved({ at: now, state: 'taking', title: x.name, taken: [...taken] }) as Partial<BringSearch>), stepAt: (deps.now ?? Date.now)() });
        return site.take(x, job.seriesId, series.title!);
      });
      taken.push(got.name);
      deps.log(`Packs first: show ${job.seriesId} - freeleech pack taken from the private site (${got.seeders} seeds), only the missing episodes: ${got.name}${got !== h ? ` (the first choice did not fit on the disk: ${h.name})` : ''}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      why = `${h.name}: ${msg}`;
      // Downloads paused, the engines silent, no room, or a limit of the site's own used up: the next would fare no better.
      if (/downloads_paused|engines_unavailable|no_room_private/.test(msg) || deps.site.lasting?.test(msg)) break;
    }
  }
  return decide({ at: now, state: taken.length ? 'taken' : 'none', taken, ...(why ? { why } : {}) });
}

/**
 * Packs first (the owner, Dec 4): a whole-show pack from the public sites when it pays (the whole show asked, two fully
 * aired seasons mostly missing at least, engines/packsfirst.ts), taken for the missing episodes only. Saved as `looking`
 * before the sites are asked and as `taking` before the take (rule 1); the sites silent are asked again at later ticks,
 * `SITE_TRIES` times at most (rule 6, rule 7); a decision either way goes on to `searching`.
 */
async function showPackStep(deps: BringSearchDeps, job: BringSearch, now: number, set: (p: Partial<BringSearch>) => void, missing: (x: Ep) => boolean, inScope: (x: Ep) => boolean): Promise<void> {
  const e = deps.engine;
  const decide = (note: ShowPackNote, phase: BringSearch['phase'] = 'searching') => {
    if (note.state === 'none' || note.state === 'taken') deps.log(`Packs first: show ${job.seriesId} - whole-show pack ${note.state === 'taken' ? `taken: ${note.title} (${note.seeders} seeds), only the ${note.eps?.length ?? 0} missing episode(s) it holds come from it` : `none (${note.why}); season by season`}`);
    set({ showPack: note, phase });
  };
  const eps = await e.get<Ep[]>(`/episode?seriesId=${job.seriesId}`).catch(() => null);
  if (!Array.isArray(eps)) {
    // Nothing told (rule 6): asked again at the next tick, then season by season.
    if (now - job.phaseAt > PLAN_LIMIT_MS) decide({ at: now, state: 'skipped', why: 'the shows engine did not answer' });
    return;
  }
  const left = new Set(job.brought);
  // The episodes a pack of these seasons brings: the missing ones, not those a download already here brings.
  const bringsOf = (seasons: ShowPackNote['seasons']) => eps.filter((x) => missing(x) && inScope(x) && !left.has(x.id) && !!seasons && coveredBy(seasons, [x.seasonNumber]).length > 0).map((x) => x.id);
  const sp = job.showPack;
  if (sp?.state === 'taking') {
    // A restart cut the take: its job is there (taken) or not (not taken; never taken twice on a guess).
    const pj = (deps.store.get<SeriesPackJob[]>('packs.series') ?? []).find((x) => x.seriesId === job.seriesId && x.title === sp.title);
    return decide(pj ? { ...sp, state: 'taken', eps: bringsOf(sp.seasons) } : { ...sp, state: 'none', why: 'the take was cut by a restart' });
  }
  if (!sp || sp.state !== 'looking') {
    if (job.season != null) return decide({ at: now, state: 'skipped', why: 'one season asked' });
    const seasons = showPackPays(eps, left, now);
    if (!seasons.length) return decide({ at: now, state: 'skipped', why: 'fewer than two seasons mostly missing' });
    if (!deps.showPacks) return decide({ at: now, state: 'skipped', why: 'not available here' });
    if ((deps.store.get<SeriesPackJob[]>('packs.series') ?? []).some((x) => x.seriesId === job.seriesId)) return decide({ at: now, state: 'skipped', why: 'a pack of the show is already followed' });
    set({ showPack: { at: now, state: 'looking', tries: 0 } });
  }
  const look = job.showPack!;
  if ((look.tries ?? 0) >= SITE_TRIES) return decide({ ...look, state: 'none', why: `the public sites did not answer (${look.tries} tries)` });
  // Counted before the ask (a restart in the middle counts it).
  set({ showPack: { ...look, tries: (look.tries ?? 0) + 1 }, stepAt: now });
  const series = await e.get<{ title?: string; year?: number; qualityProfileId?: number }>(`/series/${job.seriesId}`).catch(() => null);
  const profile = series?.qualityProfileId != null ? await e.get<{ items?: ProfileItem[] }>(`/qualityprofile/${series.qualityProfileId}`).catch(() => null) : null;
  const files = await e.get<{ quality?: { quality?: { resolution?: number } } }[]>(`/episodefile?seriesId=${job.seriesId}`).catch(() => null);
  if (!series?.title || !profile || !Array.isArray(files)) return; // the engine silent: asked again at the next tick
  let results;
  try {
    // The shows engine's own season search is asked for the first mostly-missing season (it finds packs the text search
    // does not, engines/seriespacks.ts).
    results = await deps.showPacks!.search(series.title, { year: series.year, seriesId: job.seriesId, season: showPackPays(eps, left, now)[0] ?? 1 });
  } catch (err) {
    const tries = job.showPack?.tries ?? 1;
    const why = err instanceof Error ? err.message : String(err);
    if (tries >= SITE_TRIES) return decide({ ...job.showPack!, state: 'none', why: `the public sites did not answer (${tries} tries: ${why})` });
    deps.log(`Packs first: show ${job.seriesId} - the public sites did not answer (${why}); asked again at the next tick`);
    return;
  }
  // Re-read after the wait (rule 3): what is missing now.
  const seasons = showPackPays(eps, left, now);
  const allowed = allowedResolutions(profile.items ?? []);
  const res = files.map((f) => f.quality?.quality?.resolution ?? 0);
  // Only standard definition exists for the show: its library files are all SD.
  const sdOk = res.length > 0 && res.every((r) => r > 0 && r <= 576);
  const c = chooseShowPack(results, { show: series.title, year: series.year, seasons, allowed, rank: rankedResolutions(profile.items ?? []), sdOk, notAv1: av1Preferred(deps.store) });
  if (!c.pack) return decide({ ...job.showPack!, state: 'none', why: refusedWords(c.checked, c.refused) });
  const p = c.pack;
  const note: ShowPackNote = { ...job.showPack!, state: 'taking', title: p.title, guid: p.guid, seeders: p.seeders, seasons: p.seasons };
  set({ showPack: note });
  try {
    await deps.showPacks!.take(p, job.seriesId, series.title, { kind: 'missing' });
  } catch (err) {
    return decide({ ...note, state: 'none', why: `could not be taken: ${err instanceof Error ? err.message : String(err)}` });
  }
  decide({ ...note, state: 'taken', eps: bringsOf(p.seasons) });
}

type ProfileItem = { allowed?: boolean; quality?: { resolution?: number }; items?: ProfileItem[] };
function allowedResolutions(items: ProfileItem[]): number[] {
  const out = new Set<number>();
  const walk = (list: ProfileItem[], on: boolean) => {
    for (const i of list) {
      if (i.quality?.resolution && (on || i.allowed)) out.add(i.quality.resolution);
      if (i.items?.length) walk(i.items, on || !!i.allowed);
    }
  };
  walk(items, false);
  return [...out];
}
/**
 * The resolutions the profile takes, in its own order, best first (the engine lists a profile's qualities from the
 * lowest to the highest; a resolution counts at its highest place). A pack is chosen by it (packsfirst.ts `qualityRank`).
 */
export function rankedResolutions(items: ProfileItem[]): number[] {
  const out: number[] = [];
  const walk = (list: ProfileItem[], on: boolean) => {
    for (const i of list) {
      if (i.quality?.resolution && (on || i.allowed)) out.push(i.quality.resolution);
      if (i.items?.length) walk(i.items, on || !!i.allowed);
    }
  };
  walk(items, false);
  return [...new Set(out.reverse())];
}

/**
 * Each mostly-missing season's pack, right away (the season-pack swap's own choice and checks, engines/seasonpacks.ts):
 * never beside anything of the season already on its way (the queue read now; not read: none tried, rule 6), never a
 * show moved to another disk lately, a private site's pack only with room for it. One season after another, each saved
 * as it is done (a restart goes on with the next). The seasons whose pack was taken.
 */
async function seasonPacksNow(deps: BringSearchDeps, job: BringSearch, seasons: number[]): Promise<number[]> {
  const e = deps.engine;
  const sp = job.showPack?.state === 'taken' ? job.showPack : null;
  const todo = seasons.filter((s) => !(sp?.seasons && coveredBy(sp.seasons, [s]).length) && !(job.seasonPacks ?? []).some((x) => x.season === s));
  const taken = () => (job.seasonPacks ?? []).filter((x) => x.state === 'taken' || x.state === 'queued' || x.state === 'covered').map((x) => x.season);
  if (!todo.length) return taken();
  const note = (n: SeasonPackNote) => save(deps, Object.assign(job, { seasonPacks: [...(job.seasonPacks ?? []), n], stepAt: (deps.now ?? Date.now)() }));
  // A season a pack of the show already followed brings (one taken by hand, a freeleech pack of the private site): no
  // season pack beside it (7 Dec 2026: a whole-series pack taken by hand, then eight season packs of the same seasons).
  const followed = packsOfShow(deps.store.get<SeriesPackJob[]>('packs.series') ?? [], job.seriesId);
  for (const s of [...todo]) {
    const by = followed.find((x) => x.seasons === 'all' || x.seasons.includes(s));
    if (!by) continue;
    note({ season: s, state: 'covered', title: by.title });
    todo.splice(todo.indexOf(s), 1);
  }
  if (!todo.length) return taken();
  const q = await e.get<{ records?: { seriesId?: number; seasonNumber?: number; episode?: { seasonNumber?: number } }[] }>('/queue?pageSize=1000&includeEpisode=true', 120_000).catch(() => null);
  if (!Array.isArray(q?.records)) {
    deps.log(`Packs first: show ${job.seriesId} - the download queue could not be read; no season pack tried, the seasons are searched`);
    return taken();
  }
  const notAv1 = av1Preferred(deps.store);
  for (const s of todo) {
    if (q.records.some((r) => r.seriesId === job.seriesId && (r.seasonNumber ?? r.episode?.seasonNumber) === s)) {
      // Something of it is on its way already: its search (which takes what is not) instead.
      note({ season: s, state: 'none', why: 'something of it is already downloading' });
      continue;
    }
    const releases = await e.get<Release[]>(`/release?seriesId=${job.seriesId}&seasonNumber=${s}`, 180_000).catch(() => null);
    if (!Array.isArray(releases)) {
      note({ season: s, state: 'silent', why: 'the sites did not answer' });
      continue;
    }
    const choices = packChoices(releases, 0, notAv1);
    if (!choices.length) {
      note({ season: s, state: 'none', why: `no well-seeded pack (${releases.filter((r) => r.fullSeason).length} packs checked)` });
      continue;
    }
    if (movedLately(deps.store as never, 'tv', job.seriesId)) {
      note({ season: s, state: 'none', why: 'the show was moved to another disk lately' });
      continue;
    }
    // Quality first never costs a pack (review, Dec 9): the best one that does not fit is passed over for the next that does.
    const fit = await firstThatFits(choices, (r) => roomForGrab(e as never, { indexer: r.indexer, indexerId: r.indexerId, size: r.size, seriesId: job.seriesId }, diskOfContainerPath));
    if (!fit.choice) {
      note({ season: s, state: 'none', why: `${fit.refusal?.disk} has too little room (${fit.refusal?.why})` });
      continue;
    }
    const choice = fit.choice;
    const ok = await e.post('/release', { guid: choice.pack.guid, indexerId: choice.pack.indexerId }).then(() => true, () => false);
    note(ok ? { season: s, state: 'taken', title: choice.pack.title, seeders: choice.pack.seeders ?? 0 } : { season: s, state: 'none', why: 'the grab failed' });
    deps.log(`Packs first: show ${job.seriesId} season ${s} - ${ok ? `season pack taken (${choice.pack.seeders} seeds)${choice.byPreference ? ', not AV1 because a TV here does not play it' : ''}: ${choice.pack.title}` : `the season pack could not be grabbed: ${choice.pack.title}`}`);
  }
  return taken();
}

/**
 * The seasons each followed pack of the show brings: by its mode (one season), else by its name (`packCovers`). A pack
 * kept with episodes left out, or one switched to take nothing, brings nothing more.
 */
function packsOfShow(list: SeriesPackJob[], seriesId: number): { title: string; seasons: number[] | 'all' }[] {
  return list.flatMap((j) => {
    const seasons = j.seriesId === seriesId ? packBrings(j) : null;
    return seasons ? [{ title: j.title, seasons }] : [];
  });
}

/**
 * Whether a followed pack of the private site still brings this episode of the show: a seed pack, not kept and not
 * switched to take nothing, whose seasons (`packBrings`) hold it; once its files are chosen, only the episodes chosen.
 */
function sitePackBrings(list: SeriesPackJob[], seriesId: number): (season: number, episode: number) => boolean {
  const packs = list.filter((j) => j.seriesId === seriesId && j.seed).flatMap((j) => {
    const seasons = packBrings(j);
    return seasons ? [{ seasons, eps: j.selected && j.wantedEps && !(j.unparsed ?? 0) ? new Set(j.wantedEps) : null }] : [];
  });
  return (season, episode) => packs.some((p) => (p.seasons === 'all' || p.seasons.includes(season)) && (!p.eps || p.eps.has(`${season}:${episode}`)));
}

/**
 * The search of what is left: a mostly-missing season as a whole (`SeasonSearch`: the engine prefers its pack, and skips
 * the episodes not followed), the scattered rest in one `EpisodeSearch`; never one search per episode of such a season.
 */
async function searchRest(deps: BringSearchDeps, seriesId: number, eps: Ep[], ids: number[], now: number): Promise<void> {
  if (!ids.length) return;
  const set = new Set(ids);
  // Mostly missing counting only these: the other episodes with no file are on their way or being brought.
  const whole = mostlyMissing(eps, new Set(eps.filter((x) => !set.has(x.id)).map((x) => x.id)), now).filter((s) => eps.some((x) => set.has(x.id) && x.seasonNumber === s));
  for (const s of whole) await deps.engine.post('/command', { name: 'SeasonSearch', seriesId, seasonNumber: s });
  const single = eps.filter((x) => set.has(x.id) && !whole.includes(x.seasonNumber)).map((x) => x.id);
  if (single.length) await deps.engine.post('/command', { name: 'EpisodeSearch', episodeIds: single });
}

/**
 * A pack's own bring, planned: every season with a missing episode, only the offers of that pack's own files (by their
 * titles, whole, on the show's disk: the plan's own rules). Then one run per show, the next seasons after it (`next`), as
 * "Download all missing" does, but nothing is followed, unfollowed or searched. Refused for now (somebody watching, the
 * library busy, the engine at work or silent): asked again every 10 minutes, a day at most (rule 7); then ended, said why.
 */
async function packPlanning(deps: BringSearchDeps, job: BringSearch, now: number, set: (p: Partial<BringSearch>) => void, finish: (p: Partial<BringSearch>) => void, missing: (x: Ep) => boolean): Promise<void> {
  if (job.waitAt && now - job.waitAt < PACK_AGAIN_MS && now - job.at <= PACK_LIMIT_MS) return;
  const wait = (why: string) => {
    if (now - job.at > PACK_LIMIT_MS) {
      deps.log(`Bring from a download (a pack): show ${job.seriesId} - still refused after a day (${why}); not brought`);
      return finish({ why: `refused for a day: ${why}`, after: { placed: [], searched: [] } });
    }
    if (job.waitWhy !== why) deps.log(`Bring from a download (a pack): show ${job.seriesId} - waits (${why}); asked again every 10 minutes`);
    set({ waitWhy: why, waitAt: now });
  };
  // Asked first, before any plan is made (a plan reads the engine and the download program at length).
  if (openBringOf(deps.store, job.seriesId)) return wait('waiting_run');
  const notNow = deps.busy?.();
  if (notNow) return wait(notNow);
  const eps = await deps.engine.get<Ep[]>(`/episode?seriesId=${job.seriesId}`).catch(() => null);
  if (!Array.isArray(eps)) return wait('engine_silent');
  const seasons = [...new Set(eps.filter(missing).map((x) => x.seasonNumber))].sort((a, b) => a - b);
  const ready: { s: number; offers: Extract<Awaited<ReturnType<typeof seasonBringPlan>>, { ok: true }>['ready']; p: Extract<Awaited<ReturnType<typeof seasonBringPlan>>, { ok: true }> }[] = [];
  for (const s of seasons) {
    const p = await seasonBringPlan(deps, job.seriesId, s);
    if (!p.ok || p.sending) continue;
    const offers = p.ready.filter((b) => b.hash.toLowerCase() === job.pack);
    if (offers.length) ready.push({ s, offers, p });
  }
  if (!ready.length) {
    deps.log(`Bring from a download (a pack): show ${job.seriesId} - none of the missing episodes can be brought from the pack's files (the show's page says why for each)`);
    return finish({ why: 'nothing_ready', after: { placed: [], searched: [] } });
  }
  // Read again after the plans (rule 3): a run opened meanwhile is waited for.
  if (openBringOf(deps.store, job.seriesId)) return wait('waiting_run');
  const { s, offers, p } = ready[0];
  const a = await seasonConfirm(deps, job.seriesId, s, [], [], offers.map((b) => b.key), 'downloadAll', p.planned);
  const run = seasonRunOf(deps.store, job.seriesId, s);
  if (!a.ok || !run || !runIsOpen(run)) return wait(a.ok ? 'not_started' : a.why);
  const later = ready.slice(1);
  const brought = [...offers, ...later.flatMap((x) => x.offers)].map((b) => b.episode.id);
  deps.log(`Bring from a download (a pack): show ${job.seriesId} season ${s} - ${offers.length} episode(s) brought from the pack's own files${later.length ? `; then season(s) ${later.map((x) => x.s).join(', ')} (${brought.length - offers.length} more), one at a time` : ''}; nothing searched`);
  set({ phase: 'waiting', brought, run: { season: s, at: run.at }, next: later.map((x) => x.s), placed: [], waitWhy: undefined, waitAt: undefined });
}

/**
 * The owner's "Stop looking for this episode" / "Look for it again" (routes/library.ts): his choice from now on. An open
 * job no longer owns those episodes' follow (rule 2): it neither follows them again nor searches them afterwards.
 */
export function noteOwnerFollow(store: SeasonDeps['store'], episodeIds: number[]): void {
  const all = store.get<BringSearch[]>(BRING_SEARCH_KEY) ?? [];
  if (!all.some((j) => j.phase !== 'done' && (j.unfollowed ?? []).some((id) => episodeIds.includes(id)))) return;
  store.set(BRING_SEARCH_KEY, all.map((j) => (j.phase !== 'done' && j.unfollowed ? { ...j, unfollowed: j.unfollowed.filter((id) => !episodeIds.includes(id)) } : j)));
}

/** State now: an open job stuck in a step that should take seconds (planning, searching), or waiting with no run open. */
export function bringSearchLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const all = get<BringSearch[]>(BRING_SEARCH_KEY) ?? [];
  const open = all.filter((j) => j.phase !== 'done');
  const broken: string[] = [];
  for (const j of open) {
    // Planning waits on purpose while a run of the show is open (that run has its own line and limits).
    if (j.phase === 'planning' && openBringOf({ get } as never, j.seriesId)) continue;
    // A pack's bring refused for now waits on purpose, a day at most (its own limit ends it).
    if (j.phase === 'planning' && j.pack && j.waitWhy) continue;
    // `packs` has its own line (engines/packsfirst.ts `packsFirstLine`); a season pack asked per season moves `stepAt`.
    if ((j.phase === 'planning' || j.phase === 'searching') && now - Math.max(j.phaseAt, j.stepAt ?? 0) > STUCK_MS) broken.push(`show ${j.seriesId}: still ${j.phase} since ${new Date(j.phaseAt).toISOString()}`);
  }
  const last = [...all].sort((a, b) => b.at - a.at)[0];
  return { machine: 'Download all missing: bring first, then search', state: last ? `show ${last.seriesId}${last.season != null ? ` S${String(last.season).padStart(2, '0')}` : ''}: ${last.phase} · ${open.length} open` : 'none in 7 d', ...(last ? { since: new Date(last.phaseAt).toISOString() } : {}), broken };
}

/** The report's lines: each job of the last week. */
export function bringSearchReport(get: <T>(key: string) => T | null): string {
  const all = (get<BringSearch[]>(BRING_SEARCH_KEY) ?? []).sort((a, b) => b.at - a.at);
  if (!all.length) return 'none in 7 days';
  return all
    .map((j) => `${new Date(j.at).toISOString().slice(0, 16)}Z show ${j.seriesId}${j.season != null ? ` S${String(j.season).padStart(2, '0')}` : ''}: ${j.phase} since ${new Date(j.phaseAt).toISOString().slice(0, 16)}Z · brought ${j.brought.length} (${j.brought.join(', ') || 'none'})${j.pack ? '' : ` · searched ${j.searched == null ? (j.phase === 'done' ? 'the whole' : 'not yet') : `${j.searched.length}`}`}${j.next?.length ? ` · then season(s) ${j.next.join(', ')}` : ''}${j.after ? ` · afterwards ${j.after.placed.length} in their episodes, ${j.after.searched.length} searched` : ''}${j.pack ? ` · from the pack ${j.pack.slice(0, 8)} only, nothing searched` : ''}${j.waitWhy ? ` · waits: ${j.waitWhy}` : ''}${j.showPack || j.seasonPacks?.length || freeNoteOf(j) ? ` · ${packsWords(j)}` : ''}${j.ownerAsked ? ' · then the owner\'s own ask' : ''}${j.why ? ` (${j.why})` : ''}`)
    .join('\n');
}
