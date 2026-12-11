/**
 * What a Home card says, from Core's answer (GET /api/activity, docs/STATE-MACHINES.md 12.5): its one line, its
 * status word. Plain functions with plain tests (core/test/homecard.test.ts), so no rule lives only in a component.
 * Nothing here reads the engines' English text: Core's verdict says what a download needs.
 */
import type { ActivityItem, PlacedEpisode, VerdictEpisode, VerdictNeed, VerdictNote, ViewingStatus } from './api.ts';
import { whenText } from './quietall.ts';
import { rowSlowOnly } from './viewing.ts';

/** Every reason Core gives for a need, and every kind of note (a test holds them to core/src/engines/verdict.ts). */
export const NEEDS = ['packKept', 'packUnchecked', 'packOrphan', 'packDead', 'notUpgradeGone', 'notUpgradePrivate', 'unclear', 'unclearMovie', 'filesGone', 'noVideo', 'engineSays', 'fakePrivate', 'packNumbering'] as const satisfies readonly VerdictNeed[];
export const NOTES = ['keptSeeding', 'packBringing', 'noSourcesPrivate', 'packWaits', 'cleanerRemoves', 'fakeRemoves', 'cleanerReleases', 'notUpgradeSeeding', 'notUpgrade', 'noSources', 'movieImport', 'movieImportSent', 'enginePending', 'packOrphanSeeding', 'packNothingNeeded', 'packNothingTaken', 'heldNotNeeded'] as const satisfies readonly VerdictNote[];

/** As much of a download as its card's words read. `progress`, `speed`: null on a pack Core sends from its job alone. */
export type CardItem = Pick<ActivityItem, 'status' | 'verdict' | 'phase'> & { progress: number | null; speed: number | null; seeds: number | null; adding?: boolean; notAdded?: boolean; seasonWait?: number };

/**
 * The card's one line under its bar: a need in amber, a note calm; none at all when Core has nothing to say. `values`
 * and `episodes` go into its words; `then`: a second sentence, with `left` (minutes) said as a time (`lineWords`).
 * `says`: the engine's own reason, shown under the line as the engine gave it (left to right, never translated).
 * `names`: file names the line is about, shown between its sentence and its `then`, each on its own line, left to right.
 */
export type CardLine = { tone: 'need' | 'note'; key: string; values?: Record<string, number>; episodes?: VerdictEpisode[]; then?: string; left?: number; says?: string; names?: string[] } | null;

/** Downloading with nothing coming in: what the engine's "stalled" text used to tell the page. */
const nothingComing = (i: CardItem) => (i.progress ?? 0) < 1 && i.status === 'downloading' && i.speed === 0;

/**
 * Core says what a note's promise waits for (`waits`: downloads to resume, or the library disk): the line ends so. The
 * page's own pause poll decides nothing here (before it answers, a disk that is away read "once downloads resume").
 */
export function cardLine(i: CardItem, o: { viewing: ViewingStatus | null }): CardLine {
  const v = i.verdict;
  // "Add to the library" was asked a moment ago: that, not the need it answered (the engine's queue still says blocked
  // until its import ends). Not once Core says everything of it is in the library (Dec 9: "Being added… it leaves this
  // list once the engine is done" stood beside "Remove from the list" on a download that only stayed to share).
  if (i.adding && !allInLibrary(v)) return { tone: 'note', key: 'manualImport.adding' };
  // Asked, and the engine did not carry it out: said, rather than the same question again as if nothing had been tried.
  // "Add to the library" is offered again; its sheet tells, file by file, what the engine says.
  if (i.notAdded && v && 'need' in v && (v.need === 'unclear' || v.need === 'unclearMovie')) return { tone: 'need', key: 'manualImport.notAdded' };
  // Slowed for a viewing, with sources: slow, not dead. Said in place of a no-sources line (and where the engine's
  // "stalled" once was), never over a need or another note.
  const noSources = !!v && 'note' in v && (v.note === 'noSources' || v.note === 'noSourcesPrivate');
  if ((noSources || (v === undefined && nothingComing(i))) && rowSlowOnly(o.viewing, true, i.seeds)) return { tone: 'note', key: 'viewing.rowSlow' };
  // Files of its show wait for this download before they are put in their own episodes (core/src/engines/seasonwait.ts):
  // said only when Core has nothing else to say about it.
  if (v === undefined && i.seasonWait) return { tone: 'note', key: 'place.season.wait.home', values: { n: i.seasonWait } };
  if (v === undefined) return null;
  if (v === null) return { tone: 'note', key: 'verdict.unknown' };
  if ('need' in v) {
    // The episodes it is about, named (a misnumbered pack's, or a show's still without a file).
    // A misnumbered pack after "Put each file in its own episode": what did not come in, or how many did.
    // File by file when Core counted them: how many are in, which are not (their names), and what to do.
    if (v.need === 'packNumbering' && v.tried && v.names?.length) return { tone: 'need', key: 'verdict.need.packNumberingPartly', values: { n: v.placed ?? 0, m: v.of ?? 0, k: v.names.length }, names: v.names, then: 'verdict.packNumberingRetry' };
    if (v.need === 'packNumbering' && v.tried) return { tone: 'need', key: 'verdict.need.packNumberingTried', episodes: v.episodes ?? [] };
    if (v.need === 'packNumbering' && v.placed) return { tone: 'need', key: 'verdict.need.packNumberingSome', values: { n: v.placed } };
    // A kept whole-show pack that counted what can be told: the episodes still not in the library, named, and whether its
    // bring from the download was tried; or, every named one in, how many of its videos name none.
    if ((v.need === 'packKept' || v.need === 'packUnchecked') && v.left !== undefined) {
      if (v.left > 0) return { tone: 'need', key: 'verdict.need.packLeft', values: { n: v.left }, episodes: v.episodes ?? [], then: v.tried ? 'verdict.packLeft.tried' : 'verdict.packLeft.plain' };
      if (v.need === 'packUnchecked') return { tone: 'need', key: 'verdict.need.packUncheckedNamedIn', values: { n: v.unnamed ?? 0 } };
    }
    // A pack told by its own count (no title in its names): no episode to name; the sheet shows where each file goes.
    if (v.need === 'packNumbering' && v.counted) return { tone: 'need', key: 'verdict.need.packNumberingCounted' };
    // The engine refused the import (Dec 9: "What is the problem? What do I need to decide?"): what happened, the
    // engine's own reason under it, and the choice there really is - none but leaving the list while it owes its sharing.
    if (v.need === 'engineSays') {
      const then = v.owes ? 'verdict.engineSaysThen.owes' : 'verdict.engineSaysThen.choose';
      return { tone: 'need', key: v.episodes?.length ? 'verdict.need.engineSaysMissing' : 'verdict.need.engineSays', ...(v.episodes?.length ? { episodes: v.episodes } : {}), then, ...(v.says ? { says: v.says } : {}) };
    }
    if (v.episodes?.length) return { tone: 'need', key: `verdict.need.${v.need}`, episodes: v.episodes };
    return { tone: 'need', key: `verdict.need.${v.need}` };
  }
  if (v.waits) return { tone: 'note', key: `verdict.${v.waits === 'disk' ? 'noteDisk' : 'noteResume'}.${v.note}` };
  if (v.note === 'packBringing') return { tone: 'note', key: 'verdict.note.packBringing', values: { n: v.count ?? 0 } };
  // Everything already in the library, said fully: how many the library keeps joined, and what is done with the copy -
  // removed now (not from a private site, or its sharing done), or kept sharing with the private site until a time Core counted.
  if (v.note === 'cleanerReleases' && (v.joined || v.seed || v.placed)) {
    const base = v.placed ? { key: 'verdict.allIn.placed', values: { n: v.placed } } : v.joined ? { key: v.joined > 2 ? 'verdict.allIn.joinedMany' : 'verdict.allIn.joined', values: { n: v.joined } } : { key: 'verdict.allIn.plain' };
    const s = v.seed;
    const then = !s ? 'verdict.allIn.public' : s.ratio ? 'verdict.allIn.owesRatio' : s.left === undefined ? 'verdict.allIn.owesUnknown' : s.left > 0 ? 'verdict.allIn.owes' : 'verdict.allIn.seeded';
    return { tone: 'note', ...base, then, ...(s?.left ? { left: s.left } : {}) };
  }
  // A private site's download that only seeds: how long it still owes, so it is plain why it stays (1 December 2026).
  if (SEEDING.includes(v.note) && v.seed && (v.seed.ratio || (v.seed.left ?? 0) > 0)) {
    return { tone: 'note', key: `verdict.note.${v.note}`, then: v.seed.ratio ? 'verdict.seedRatio' : 'verdict.seedLeft', ...(v.seed.left ? { left: v.seed.left } : {}) };
  }
  return { tone: 'note', key: `verdict.note.${v.note}` };
}

/** The notes of a private site's download kept only to seed: never cancelled or replaced from its card while it still owes. */
const SEEDING: string[] = ['notUpgradeSeeding', 'keptSeeding', 'packOrphanSeeding', 'heldNotNeeded'];

/** Still owes its seeding to the private site (or what it owes is not known): Cancel and "another version" are not offered. */
export const stillSeeding = (v: CardItem['verdict']) => {
  if (!v) return false;
  // A need on a private site's download that has not seeded what its site asks (Core's `owes`).
  if ('need' in v) return !!v.owes;
  // Everything already in the library, kept only to finish its sharing (no `seed`: not from a private site).
  if (v.note === 'cleanerReleases') return !!v.seed && !(!v.seed.ratio && v.seed.left === 0);
  return SEEDING.includes(v.note) && !(v.seed && !v.seed.ratio && v.seed.left === 0);
};

type T = (key: string, options?: Record<string, unknown>) => string;

/**
 * What a pack CineHarbor takes itself is, on its card: "Season 2 pack · Only what is missing", "Pack of seasons 1–3 ·
 * Only season 2". The season first, so a line cut at the side of a phone still tells two packs of one show apart (Dec
 * 10: two season packs both read "Whole-show pack · Only what is missing"). With no seasons from Core (a whole-show
 * pack, or a name that tells none): the words as before.
 */
export function packWords(i: { seriesPack?: string; packSeasons?: number[] }, t: T): string {
  const mode = i.seriesPack ?? 'all';
  const taken = mode.startsWith('season:') ? Number(mode.split(':')[1]) : null;
  const s = i.packSeasons;
  if (!s?.length) return `${t('seriesPacks.one')} · ${mode === 'missing' ? t('seriesPacks.missing') : taken == null ? t('seriesPacks.all') : t('detail.season', { n: taken })}`;
  const what = s.length === 1 ? t('seriesPacks.cardSeason', { n: s[0] }) : t('seriesPacks.cardSeasons', { from: s[0], to: s[s.length - 1] });
  const how = mode === 'missing' ? t('seriesPacks.missing') : taken == null ? t('seriesPacks.cardAll') : s.length === 1 && s[0] === taken ? null : t('seriesPacks.cardOnly', { n: taken });
  return how ? `${what} · ${how}` : what;
}

/** Episodes named in a line: "S07E11 · Title", each kept left to right inside Hebrew, at most six. */
export function episodesText(eps: VerdictEpisode[]): string {
  const one = (e: VerdictEpisode) => `\u2068S${String(e.season).padStart(2, '0')}E${String(e.number).padStart(2, '0')}${e.title ? ` · ${e.title}` : ''}\u2069`;
  return eps.slice(0, 6).map(one).join(', ') + (eps.length > 6 ? ', …' : '');
}

/** The line in words: its sentence, the episodes and counts put in, and its second sentence with the time it names. */
export function lineWords(line: NonNullable<CardLine>, t: T, lang: string, now: Date): string {
  const { first, then } = lineParts(line, t, lang, now);
  // File names inside one string (a test, a place with no room for a list): each isolated, left to right.
  const names = line.names?.length ? ` ${line.names.map((n) => `\u2066${n}\u2069`).join(', ')}.` : '';
  return `${first}${names}${then ? ` ${then}` : ''}`;
}

/** The line's sentence and what follows it, apart: a card puts the file names (`names`) between them. */
export function lineParts(line: NonNullable<CardLine>, t: T, lang: string, now: Date): { first: string; then: string | null } {
  const first = t(line.key, { ...line.values, ...(line.episodes ? { eps: episodesText(line.episodes) } : {}) });
  return { first, then: line.then ? t(line.then, line.left ? { when: whenText(line.left, now, t, lang) } : {}) : null };
}

/** Core says everything of the download is in the library (it only stays to share, or is removed by itself). */
export const allInLibrary = (v: CardItem['verdict']) => !!v && 'note' in v && v.note === 'cleanerReleases';

/** How the line is drawn: a need amber, where the old red error line was; a note one calm grey line. */
export const lineClass = (line: CardLine) => (line?.tone === 'need' ? 'text-amber-300' : 'text-muted');

/** The word at the card's corner, and its colour. */
export type StatusWord = { key: string; tone: 'plain' | 'amber' | 'red' | 'sky' };

/** The status word's colour by its tone (a word that needs the owner's eye stands out; a plain one does not). */
export const statusClass = (tone: StatusWord['tone']) => ({ plain: '', amber: 'text-amber-300', red: 'text-red-400', sky: 'text-sky-300' })[tone];

const TONE: Record<string, StatusWord['tone']> = { stalled: 'amber', failed: 'red', failedPending: 'red', downloadClientUnavailable: 'red' };
const word = (status: string): StatusWord => ({ key: `status.${status}`, tone: TONE[status] ?? 'plain' });

/**
 * It never says the opposite of the card's line: "Needs your decision" only with a need; an import that waits (a
 * note, nothing to say, not known) is "Waiting"; a whole-show pack by its phase, not the "downloading" its item
 * carries ("The pack was downloaded…" under "Downloading" was the contradiction). A pack no job follows (`orphan`)
 * is still a torrent that downloads or has no sources, so it takes its torrent's word, as one being chosen or
 * downloading does ("Waiting" next to a moving bar was the contradiction there).
 */
export function statusWord(i: CardItem, o: { held: boolean; downloadsPaused: boolean }): StatusWord {
  if (o.held) return { key: 'newOnly.waiting', tone: 'sky' };
  if (i.adding && !allInLibrary(i.verdict)) return word('importing');
  // A blocked import that still owes its sharing has no button at all: nothing is the owner's to decide on this card yet.
  if (i.verdict && 'need' in i.verdict && i.verdict.need === 'engineSays' && i.verdict.owes) return { key: 'status.sharing', tone: 'amber' };
  if (i.verdict && 'need' in i.verdict) return { key: 'status.importBlocked', tone: 'amber' };
  // Everything in the library and only sharing on: no decision, and not a wait for anything of the owner's.
  if (i.verdict && 'note' in i.verdict && i.verdict.note === 'cleanerReleases' && stillSeeding(i.verdict)) return { key: 'status.sharing', tone: 'plain' };
  // A pack held from import, whole: it only shares on.
  if (i.verdict && 'note' in i.verdict && i.verdict.note === 'heldNotNeeded' && (i.progress ?? 0) >= 1) return { key: 'status.sharing', tone: 'plain' };
  // A pack that takes nothing and got nothing is no download waiting for sources (6 Dec 2026): it waits to be removed.
  if (i.verdict && 'note' in i.verdict && (i.verdict.note === 'packNothingNeeded' || i.verdict.note === 'packNothingTaken')) return word('waiting');
  if (i.phase === 'importing') return word('importing');
  if (i.phase && i.phase !== 'choosing' && i.phase !== 'downloading' && i.phase !== 'orphan') return word('waiting');
  if ((i.progress ?? 0) < 1 && (i.status === 'downloading' || i.status === 'queued') && o.downloadsPaused) return word('paused');
  if (i.status === 'importBlocked' || (i.status === 'importPending' && i.verdict !== undefined && i.verdict !== null)) return word('waiting');
  if (nothingComing(i) && i.seeds === 0) return word('stalled');
  return word(i.status);
}

/** What Core says of who answered (GET /api/activity): `engines`, `sources` (absent from a Core before them). */
export type Answered = { engines?: 'ok' | 'starting' | 'held' | 'down' | 'silent'; sources?: { movies: boolean; tv: boolean; torrents: boolean }; items: number };

/**
 * What the list shows besides its cards. `unknown`: no list at all, only the sentence that it comes back when the
 * engines are up (held, starting, down, with nothing listed). `lines`: a queue that did not answer is one line in
 * place of its items ("not known right now, no download was removed"); `silent` gives both, and the packs. `empty`:
 * "nothing downloading", only when every queue answered and holds nothing.
 */
export function listView(a: Answered): { lines: ('movies' | 'tv')[]; unknown: boolean; empty: boolean } {
  const engines = a.engines ?? 'ok';
  if (a.items === 0 && engines !== 'ok' && engines !== 'silent') return { lines: [], unknown: true, empty: false };
  const lines = (['movies', 'tv'] as const).filter((q) => a.sources && !a.sources[q]);
  return { lines, unknown: false, empty: a.items === 0 && lines.length === 0 };
}

/** The speed line under the title: a direction Core could not read (null) is left out; both not known, no line. */
export function speedLine(down: number | null | undefined, up: number | null | undefined): { dir: 'down' | 'up'; speed: number }[] {
  return [
    ...(down != null ? [{ dir: 'down' as const, speed: down }] : []),
    ...(up != null ? [{ dir: 'up' as const, speed: up }] : []),
  ];
}

/**
 * "Slow because most downloads have no source right now", on the speed line: only beside a download speed that is
 * itself under the limit Core judged by (`slowUnder`, sent with its verdict while that is fresh: GET
 * /api/downloads/stuck). The verdict is read every 30 seconds and can be half an hour old; the speed is read every 5.
 * Shown as a bare yes, the page said "↓ 78.2 MB/s · slow because…" (the owner, Nov 23).
 */
export function slowBecauseOfSources(down: number | null | undefined, slowUnder: number | null | undefined): boolean {
  return down != null && slowUnder != null && down < slowUnder;
}

/** A card's percent; null when not known (a whole-show pack Core sends from its job while qBittorrent's list is not read). */
export const percentOf = (progress: number | null | undefined) => (progress == null ? null : Math.round(progress * 100));

/**
 * Which buttons a card offers. Moves only for a download with a place in qBittorrent's line, and none while its list
 * was not read (`torrents` false: a place there would be a guess). "Look for another version" only where Core has
 * something to search for in its place (`searchable`: a movie, an episode; never a whole-show pack). Cancel always,
 * except a whole-show pack's job with no torrent yet: its cancel route goes by the torrent. `list`: "Remove from the
 * list", on a private site's download in the engine's queue that still owes its sharing.
 */
export function cardButtons(i: { queueId: number; position: number | null; searchable: boolean; hash: string | null; verdict?: CardItem['verdict'] }, o: { torrents: boolean }): { moves: boolean; cancel: boolean; replace: boolean; list: boolean; via: 'queue' | 'pack' } {
  // Cancelling a private site's download before its seeding is done is a hit and run; its card offers neither button till then.
  const owes = stillSeeding(i.verdict);
  // "Remove from the list" in their place (Dec 9): the record leaves the engine's queue, the download goes on sharing.
  // Only when everything the download holds is already in the library (a note: `cleanerReleases`, `notUpgradeSeeding`).
  // Never on a need: something of it may not be in the library (an episode that did not come in, a film whose import
  // was blocked), and the seeding guard would delete the only copy once seeded, with nothing looking for it again.
  const v = i.verdict;
  // A pack held from import has no record anywhere and is deleted by itself once seeded: nothing to cancel, ever.
  if (v && 'note' in v && v.note === 'heldNotNeeded') return { moves: i.position != null && o.torrents, cancel: false, replace: false, list: false, via: 'pack' };
  const list = owes && i.queueId >= 0 && !!i.hash && !!v && 'note' in v;
  return { moves: i.position != null && o.torrents, cancel: !owes && (i.queueId >= 0 || !!i.hash), replace: !owes && i.queueId >= 0 && i.searchable, list, via: i.queueId >= 0 ? 'queue' : 'pack' };
}

/**
 * "Bring them from the download": on a kept whole-show pack (no queue record, its torrent known) whose named episodes are
 * still not in the library (Core's `left`). Its bring ran by itself once; the tap runs it again (a disk back, a viewing
 * over). Not while they are being brought (`packBringing`, a note), nor on a pack kept before Core counted them.
 */
export const packBringOffered = (i: { queueId: number; hash: string | null; verdict?: CardItem['verdict'] }) =>
  i.queueId < 0 && !!i.hash && !!i.verdict && 'need' in i.verdict && (i.verdict.need === 'packKept' || i.verdict.need === 'packUnchecked') && (i.verdict.left ?? 0) > 0;

/**
 * "Add to the library": only on a download whose need is that the engine could not tell which episode or film it is
 * (Core's `unclear`, `unclearMovie`), one in the engine's queue with its torrent, and not while an import it asked is
 * under way (`adding`).
 */
export const addOffered = (i: { verdict?: ActivityItem['verdict']; queueId: number; hash: string | null; adding?: boolean; source?: ActivityItem['source'] }) =>
  !!i.verdict && 'need' in i.verdict && (i.verdict.need === 'unclear' || i.verdict.need === 'unclearMovie') && i.queueId >= 0 && !!i.hash && !i.adding && i.source !== 'pack';

/**
 * A show's group card: how many downloads, and how many are downloading now - only when qBittorrent's list was read
 * (without it every speed is 0, and "0 downloading now" would be a claim).
 */
export function showGroupLine(items: { speed: number | null }[], torrents: boolean): { key: string; n: number; active?: number } {
  if (!torrents) return { key: 'home.showGroupCount', n: items.length };
  return { key: 'home.showGroup', n: items.length, active: items.filter((x) => (x.speed ?? 0) > 0).length };
}

/** A show's "Look for another version for all": only when each of its downloads can be searched for (its question says so). */
export const showReplaceOffered = (items: { queueId: number; searchable: boolean }[]) => {
  const one = items.filter((i) => i.queueId >= 0);
  return one.length > 0 && one.every((i) => i.searchable);
};

/**
 * The question before "Look for another version", with the words of its buttons. A version the engine grabbed itself
 * is blocklisted by the delete (`blocklist=true`), so it is not picked again; one CineHarbor took itself names no site.
 */
export const replaceAsk = (grabbed: boolean) => ({ key: grabbed ? 'queue.replaceConfirmGrabbed' : 'queue.replaceConfirmOwn', yes: 'queue.replace', no: 'common.keep' });

/** The question before a tap on a card: "Cancel download" its own (what is downloaded is deleted), "another version" as above. */
export const removeAsk = (i: { grabbed: boolean }, blocklist: boolean) => (blocklist ? replaceAsk(i.grabbed) : { key: 'queue.confirmCancelTitle', yes: 'queue.cancel', no: 'common.keep' });

/** What Core's answer to a cancel or "another version" means to the owner, when it is more than "done". */
export function answerSaid(a: { ok: true; gone?: true; searching?: boolean } | null | undefined, blocklist: boolean): { key: string; error: boolean } | null {
  // No record of it was left (imported, cancelled before, the other device): nothing was changed, and that is no failure.
  if (a?.gone) return { key: 'queue.gone', error: false };
  // Deleted, but no search started (nothing to search for, or the engine refused): the owner searches on the title's page.
  if (blocklist && a?.searching === false) return { key: 'queue.notSearching', error: true };
  return null;
}

/** The one toast at the end of a show's loop (`GroupMove`); a download already gone counts as done and says nothing. */
export function groupEndSaid(o: { failed: number; unchecked: number; pausedNow: boolean; notSearching: number; blocklist: boolean }): { key: string; n: number } | null {
  if (o.failed) return { key: o.blocklist ? 'actionFailed.replace' : 'actionFailed.cancel', n: 0 };
  if (o.unchecked) return { key: 'actionFailed.notChecked', n: 0 };
  if (o.pausedNow) return { key: 'actionFailed.pausedReplace', n: 0 };
  if (o.notSearching) return { key: o.notSearching === 1 ? 'queue.notSearching' : 'queue.notSearchingMany', n: o.notSearching };
  return null;
}

/**
 * A download "new only" holds keeps its own "Download now" (`held`: Core's held hashes, lower case). `allowing`: the
 * hashes whose request is on its way, kept outside the card (a poll can redraw the card meanwhile): the button is off
 * then, so a second tap does not send it twice.
 */
export function downloadNowButton(hash: string | null, held: Set<string>, allowing: Set<string>): { disabled: boolean } | null {
  const h = hash?.toLowerCase();
  if (!h || !held.has(h)) return null;
  return { disabled: allowing.has(h) };
}

/**
 * After a move the list is read again at once; when Core did not see the move in qBittorrent's list within its
 * limit (`seen: false`), or did not say (a Core from before, which never waits), once more this many ms later: the
 * list can show the old places for a moment after a move. A move that failed (null) is read once, as before.
 */
export const moveReadAgainMs = (a: { ok: true; seen?: boolean } | null): number | null => (a && a.seen !== true ? 2000 : null);

/**
 * The hit-and-run question for one download, from Core's 409 answer: downloaded in part, it must share until ratio 1:1
 * (the site counts no hours for it); finished, how long it still shares, from its own seeded time (`minutesLeft`, the
 * seeding guard's hours for it); else the guard's hours for it (`hours`; 80 when Core did not say).
 */
export function hnrWords(t: T, name: string, info: unknown, lang: string, now: Date): string {
  const i = (info ?? {}) as { untilRatio?: unknown; hours?: unknown; minutesLeft?: unknown };
  if (i.untilRatio) return t('queue.hnrWarningPart', { name });
  const hours = Number(i.hours) || 80;
  const left = Number(i.minutesLeft);
  if (left > 0) return t('queue.hnrWarningLeft', { name, hours, when: whenText(left, now, t, lang) });
  return t('queue.hnrWarning', { name, hours });
}

/** "Put each file in its own episode" on a card: a show's pack numbered otherwise than the library, not being added now. */
export const placeOffered = (i: { verdict?: ActivityItem['verdict']; queueId: number; hash: string | null; adding?: boolean; source?: ActivityItem['source'] }) =>
  !!i.verdict && 'need' in i.verdict && i.verdict.need === 'packNumbering' && i.queueId >= 0 && !!i.hash && !i.adding && i.source !== 'pack';

/**
 * Whether a season says the line of its last run of "Put each file in its own episode" (the show's page). A plain
 * "Done: N files are now in their own episodes" is not said once the season is found wrong again (Dec 9: a pack imported
 * over a season put right nine days before, and "Done" stood right above "Some files sit in the wrong episodes"). A run
 * that tells why the season is still wrong (files that went back or wait on the disk, a put back) stays. A run that
 * only brought episodes from a download has its own lines.
 */
export function runLineShown(run: { phase: string; files: number; putBack: number; held: number; bring?: unknown[] }, o: { flagged: boolean; onTheWay: boolean }): boolean {
  if (run.files === 0 && run.bring?.length && !o.onTheWay) return false;
  if (o.flagged && !o.onTheWay && run.phase === 'done' && !run.putBack && !run.held) return false;
  return true;
}

/** What the sheet's OK sends: the files Core said it would send, nothing else. */
export const placePaths = (files: { path: string; state: string }[]) => files.filter((f) => f.state === 'send').map((f) => f.path);

/**
 * A sent file's "replaces" line: an empty place, the next episode (the usual case of a pack numbered one lower), other
 * episodes (named), or the file it already is.
 */
export function replacesWords(r: { episode: { season: number; number: number }; holds: PlacedEpisode[] | null }, t: T): string {
  if (!r.holds) return t('place.replacesUnknown');
  if (!r.holds.length) return t('place.fillsEmpty');
  if (r.holds.length === 1 && r.holds[0].season === r.episode.season && r.holds[0].number === r.episode.number + 1) return t('place.replacesNext', { eps: episodesText(r.holds) });
  return t('place.replacesOther', { eps: episodesText(r.holds) });
}
