/**
 * What Home says about a download, from facts Core holds at the moment it answers: never a guess.
 * (The table itself, and why each row is what it is: docs/STATE-MACHINES.md, section 12.5.)
 */
import { dropFrom, duty as seedDuty, siteIndexer, sites } from '../sites/index.ts';
import type { SeedMemory } from '../sites/site.ts';
import { PACKS_CATEGORY, type SeriesPackJob } from './seriespacks.ts';
import { fakeMessage, importsItself, isDead, keptFromReplace, lostFiles, notAnUpgrade, type MovieImportTry } from './stalled.ts';
import { lookAtFiles, type PackEpisode } from './queuemsg.ts';

/**
 * Where a whole-show pack is, read from its stored job (`packs.series`):
 * - `orphan`: a pack torrent no job follows;
 * - `kept`: the import left wanted episodes without a file (`kept`, and the import could be checked);
 * - `keptUnchecked`: kept, and what got in could not be checked (no episode told from its files, or some
 *   videos name none: `unparsed` > 0);
 * - `importing`: its import command was sent (`commandId`);
 * - `dvdWait`: it waits for the show to accept DVD quality (`dvdWaitAt` set, `sdReady` not; the wait is never
 *   cleared, so `sdReady` is what ends it);
 * - `choosing`: its files are not chosen yet (`selected` not set);
 * - `downloading`: anything else.
 */
export type PackPhase = 'choosing' | 'downloading' | 'importing' | 'dvdWait' | 'kept' | 'keptUnchecked' | 'orphan';

export function packPhase(j: SeriesPackJob | undefined): PackPhase {
  if (!j) return 'orphan';
  // The same test as the round's own `missingAfterImport`: no wanted episode, or a video that names none.
  if (j.kept) return !(j.wantedEps ?? []).length || (j.unparsed ?? 0) > 0 ? 'keptUnchecked' : 'kept';
  if (j.commandId) return 'importing';
  if (j.dvdWaitAt && !j.sdReady) return 'dvdWait';
  if (!j.selected) return 'choosing';
  return 'downloading';
}


/** Only the owner will end it. */
export type Need = 'packKept' | 'packUnchecked' | 'packOrphan' | 'packDead' | 'notUpgradeGone' | 'notUpgradePrivate' | 'unclear' | 'unclearMovie' | 'filesGone' | 'noVideo' | 'engineSays' | 'fakePrivate' | 'packNumbering';
/** It ends by itself, or it waits: said calmly. */
export type Note = 'keptSeeding' | 'packBringing' | 'noSourcesPrivate' | 'packWaits' | 'cleanerRemoves' | 'fakeRemoves' | 'cleanerReleases' | 'notUpgradeSeeding' | 'notUpgrade' | 'noSources' | 'movieImport' | 'movieImportSent' | 'enginePending' | 'packOrphanSeeding' | 'packNothingNeeded' | 'packNothingTaken' | 'heldNotNeeded';
/**
 * `undefined`: nothing to say beyond the status. `null`: not known right now (a fact the first row that can apply
 * needs was not read). `waits`: what the cleaner waits for before the note's promise can happen: `resume` while
 * downloads are paused (it does nothing then), else `disk` while the library disk is away, for the steps that need it.
 */
export type Waits = 'resume' | 'disk';
/**
 * Said with a need: the episodes it is about (`packNumbering`: what a misnumbered pack's refused files really are;
 * `engineSays`: a show's episodes of the download still without a file). With `cleanerReleases`: how many files the
 * library keeps joined (`joined`), and for a private site's torrent what it still owes the site (`seed`: minutes `left`, 0 when
 * done; `ratio` when it was downloaded in part; empty when that cannot be told - not finished, no row).
 * A kept whole-show pack whose job counted what can be told (`told`): `left`, how many of the episodes its files name are
 * still not in the library (`episodes` names them; `tried`: its bring from the download ended and they are still out),
 * and `unnamed`, how many of its videos name no episode when every named one is in. `packBringing` (`count`): they are
 * being brought from the download now.
 * Dec 9: `counted` (`packNumbering`): the pack is told by its own count, its names carry no title, so no episode is
 * named; `says` (`engineSays`): the engine's own first reason, shown in the card as it gave it; `owes` (both): the
 * download is from a private site and has not seeded what its site asks, so its card offers neither Cancel nor another version.
 */
export type Verdict =
  | {
      need: Need;
      episodes?: PackEpisode[];
      tried?: true;
      placed?: number;
      /** With `tried`: how many files were sent, and the names of the ones that did not come in (`placed` did). */
      of?: number;
      names?: string[];
      left?: number;
      unnamed?: number;
      counted?: true;
      says?: string;
      owes?: true;
    }
  | { note: Note; waits?: Waits; joined?: number; placed?: number; seed?: { left?: number; ratio?: true }; count?: number }
  | null
  | undefined;

/** A row of qBittorrent's list, as far as the verdict reads it. */
export interface TorrentRow {
  hash: string;
  name?: string;
  category?: string;
  tracker?: string;
  state: string;
  progress: number;
  num_complete?: number;
  size?: number;
  total_size?: number;
  ratio?: number;
  seeding_time?: number;
  time_active?: number;
  last_activity?: number;
  added_on?: number;
  /** Bytes it ever downloaded and uploaded (qBittorrent's counters). */
  downloaded?: number;
  uploaded?: number;
}

export interface QueueRecordFacts {
  id: number;
  downloadId?: string;
  title?: string;
  trackedDownloadState?: string;
  indexer?: string;
  episodeId?: number;
  seriesId?: number;
  movieId?: number;
  statusMessages?: { title?: string; messages?: string[] }[];
  errorMessage?: string;
  /** A show's record: its episode as the engine lists it (`includeEpisode`), with its title and whether it has a file. */
  episode?: { seasonNumber: number; episodeNumber: number; title?: string | null; hasFile?: boolean };
}

/** A download in Sonarr's or Radarr's queue: everything the verdict reads, gathered once per answer. */
export interface QueueFacts {
  source: 'movies' | 'tv';
  /** Every record of this download in its engine's queue (one when it has no download id), listed or not. */
  records: QueueRecordFacts[];
  /** Every record of it that Home lists reads "already in the library". */
  allListedInLibrary: boolean;
  /** The cleaner's `junkDownloads` over the whole queue: its reasons for this download's records. */
  junk: ('fake' | 'upscale' | 'not_upgrade')[];
  /** The cleaner's `blockedButImported` over the whole queue lists this download. */
  blockedButImported: boolean;
  /** qBittorrent's list was read (an empty one while downloads or packs are followed counts as not read). */
  listRead: boolean;
  /** Its row in that list; undefined: not in it, or the list was not read. */
  torrent?: TorrentRow;
  /** A private site's by the row's tracker text or by what `fromSite` remembers (not by the record's site); null: not known. */
  trackers: boolean | null;
  /** A one-episode job is letting this pack go (`releasing`). */
  releasing: boolean;
  /** Why the cleaner cannot run now. */
  cleaner: { paused: boolean; diskAway: boolean };
  memory: SeedMemory | null;
  /** What the cleaner did with this download's movie in this run of Core (`movieImportTried`); undefined: not tried. */
  movieImport?: MovieImportTry;
  /**
   * A show's pack put in its own episodes by title (placebytitle.ts): how many files were sent, whether that was every
   * file of it (`complete`), and what came in (`checked`: `ok`, or `partial` with the episodes still `missing`).
   */
  /** `holds`: the record still keeps the download from being let go (placebytitle.ts `placedHolds`): open, or ended short by the rules of this version, not closed, under 30 days. */
  placed?: { files: number; complete: boolean; holds?: true; checked?: 'ok' | 'partial'; missing?: PackEpisode[]; placed?: number; notPlaced?: string[] };
  /**
   * A show's pack that counts a two-part story as one file, told by its own count (placebytitle.ts `packCount` over the
   * files of its torrent, with the episodes of its records): its files are numbered otherwise than the library, although
   * no name of it carries a title. Absent: not so, or its files could not be read (nothing is said on a guess).
   */
  counted?: boolean;
}

/** A whole-show pack, from its stored job (none: a pack torrent no job follows). */
export interface PackFacts {
  source: 'pack';
  job?: SeriesPackJob;
  listRead: boolean;
  torrent?: TorrentRow;
  /** A private site's by the row's tracker text or by what `fromSite` remembers; null: not known. */
  trackers: boolean | null;
  memory: SeedMemory | null;
  /** The pack's own bring from the download (engines/bringfrom.ts, by its hash): `on` while it runs, `done` once ended. */
  bring?: 'on' | 'done';
  /** The pack round switched it to take nothing (`packs.none`), and why. */
  none?: { why: 'none-missing' | 'no-match' };
}

/** "Which title or episode is this?" - the set the page read in the engines' English until now. */
const UNCLEAR = /matched to (movie|series|episode) by ID|automatic import is not possible|manual import|unknown (movie|series)|unable to (parse|identify)/i;
/** The engine's sentence that only says some file of the download was refused: the reason is in the next ones. */
const GENERIC = /One or more episodes expected in this release were not imported or missing/i;
const NO_VIDEO = /not a video file|no video files/i;
/** Stopped in qBittorrent while still downloading (qBittorrent 5 says "stopped", 4.x "paused"). */
const STOPPED_DL = /^(stoppedDL|pausedDL)$/;

/** A finished private site torrent that has not yet seeded what the site asks: the test the pack route uses (`siteOwed`). */
function owing(t: TorrentRow, memory: SeedMemory | null, category?: string): boolean {
  const o = seedDuty().owed({ hash: t.hash, name: t.name ?? '', size: t.size ?? 0, total_size: t.total_size, category: category ?? t.category, ratio: t.ratio ?? 0, seeding_time: t.seeding_time ?? 0, tracker: t.tracker }, memory);
  return !(t.progress >= 1 && !o.untilRatio && o.minutesLeft === 0);
}

/** The episodes a download's records name (a show's), for the titles in its files' names. */
const episodesOf = (records: QueueRecordFacts[]) => records.flatMap((r) => (r.episode ? [r.episode] : []));
const dutyRow = (t: TorrentRow) => ({ hash: t.hash, name: t.name ?? '', size: t.size ?? 0, total_size: t.total_size, category: t.category, ratio: t.ratio ?? 0, seeding_time: t.seeding_time ?? 0, tracker: t.tracker });

/** What a private site's torrent still owes, for the card (time left, or ratio 1:1 when taken in part; {} while unfinished). */
const seedOf = (t: TorrentRow, memory: SeedMemory | null) => {
  const duty = t.progress >= 1 ? seedDuty().duty(dutyRow(t), memory) : null;
  return { seed: !duty ? {} : duty.untilRatio ? { ratio: true as const } : { left: duty.minutesLeft } };
};

/**
 * A private site's season pack taken out of the engine's queue before its import (engines/packhold.ts): not needed, kept
 * only to seed. With what it still owes once it is whole (`seed`), as any private site's download that only seeds.
 */
export const heldVerdict = (t: TorrentRow, memory: SeedMemory | null): Verdict => ({ note: 'heldNotNeeded', ...seedOf(t, memory) });

const isDeadRow = (t: TorrentRow, now: number) =>
  isDead({ hash: t.hash, name: t.name ?? '', state: t.state, progress: t.progress, time_active: t.time_active ?? 0, last_activity: t.last_activity ?? 0, added_on: t.added_on ?? 0, num_complete: t.num_complete ?? 0, num_seeds: 0 }, now);

const messagesOf = (r: QueueRecordFacts) => [...(r.statusMessages ?? []).flatMap((m) => m.messages ?? []), ...(r.errorMessage ? [r.errorMessage] : [])];

/**
 * One verdict per download (`now` in seconds, for the cleaner's own "dead" test). A plain function over plain facts:
 * no engine is asked here. The table, row by row, is in docs/STATE-MACHINES.md (12.5).
 */
export function verdictOf(f: QueueFacts | PackFacts, now: number): Verdict {
  return f.source === 'pack' ? packVerdict(f, now) : queueVerdict(f, now);
}

function packVerdict(f: PackFacts, now: number): Verdict {
  const phase = packPhase(f.job);
  // P1, P2: kept. A private site's pack (its job says so) seeds on: calm while it owes the site; then the owner decides.
  if (phase === 'kept' || phase === 'keptUnchecked') {
    const need: Need = phase === 'kept' ? 'packKept' : 'packUnchecked';
    // What can be told (the job's `told`, Dec 3): the episodes its files name that are still not in the library. While
    // they are being brought from the download, nothing is the owner's to decide (a private site's one seeds on meanwhile).
    const told = f.job?.told;
    const lack = told?.lack ?? [];
    if (lack.length && f.bring === 'on') return { note: 'packBringing', count: lack.length };
    const said = !told
      ? {}
      : lack.length
        ? { left: lack.length, ...(f.bring === 'done' ? { tried: true as const } : {}), episodes: lack.slice(0, 60).map((k) => ({ season: Number(k.split(':')[0]), number: Number(k.split(':')[1]), title: '' })) }
        : phase === 'keptUnchecked'
          ? { left: 0, unnamed: f.job?.unparsed ?? 0 }
          : { left: 0 };
    if (!f.job?.seed) return { need, ...said };
    if (!f.listRead || !f.torrent) return null;
    return owing(f.torrent, f.memory, PACKS_CATEGORY) ? { note: 'keptSeeding' } : { need, ...said };
  }
  // P3: nothing follows it, so nothing imports it (and nothing deletes a public one). A private site's one is no decision: it
  // seeds by the site's rules and the seeding guard removes it once seeded (privateseed.ts: a pack-category torrent no
  // job follows); one with no source anywhere is not seeding, so it says that instead (it is never replaced either).
  // One stopped before it finished: the guard starts and removes only finished torrents and the cleaner skips its
  // category, so nothing ends it, and Core cannot say what will: not known.
  if (phase === 'orphan') {
    if (f.trackers === null) return null;
    if (!f.trackers) return { need: 'packOrphan' };
    // P3a: it takes nothing and got nothing (6 Dec 2026): it owes the private site nothing, and the seeding guard removes it
    // half an hour after the switch (privateseed.ts `nothingAtAll`). "You have every episode" only when the pack round
    // wrote down that this was why.
    if (f.torrent && seedDuty().nothingAtAll({ ...f.torrent, category: PACKS_CATEGORY })) return { note: f.none?.why === 'none-missing' ? 'packNothingNeeded' : 'packNothingTaken' };
    if (f.torrent && f.torrent.progress < 1 && STOPPED_DL.test(f.torrent.state)) return null;
    return f.torrent && isDeadRow(f.torrent, now) ? { note: 'noSourcesPrivate' } : { note: 'packOrphanSeeding' };
  }
  // P4: dead by the cleaner's own test (it never replaces a pack: no queue record). Only while it downloads.
  if (phase === 'choosing' || phase === 'downloading') {
    if (!f.listRead || !f.torrent) return null;
    if (!isDeadRow(f.torrent, now)) return undefined;
    const ofSite = f.job?.seed ? true : f.trackers;
    if (ofSite === null) return null;
    return ofSite ? { note: 'noSourcesPrivate' } : { need: 'packDead' };
  }
  // P5: the round tries the switch to DVD quality again by itself.
  if (phase === 'dvdWait') return { note: 'packWaits' };
  return undefined;
}

/** "Put each file in its own episode" ended short, and its record still holds the download. */
const endedShort = (f: QueueFacts) => f.source === 'tv' && f.placed?.checked === 'partial' && !!f.placed.holds;
const IMPORT = /^(importBlocked|importPending|failedPending|failed)$/;
const BLOCKED = /^import(Blocked|Pending)$/;

function queueVerdict(f: QueueFacts, now: number): Verdict {
  // Every listed record "in the library": nothing to say - unless the cleaner lets the whole download go, which Q2
  // says, or its files were put in their own episodes and not all came in (Q1b). That one is exactly this shape (Dec
  // 9): the engine filled the emptied episode by the pack's numbers, so every record reads "already imported" with a
  // file at its episode - and the card had no line and no button, while the cleaner held the download for ever.
  if (f.releasing) return undefined;
  if (f.allListedInLibrary && !(f.source === 'tv' && (f.blockedButImported || endedShort(f)))) return undefined;
  const hash = f.records.find((r) => r.downloadId)?.downloadId;
  const siteRecord = f.records.find((r) => siteIndexer(r.indexer ?? ''));
  const byIndexer = !!siteRecord;
  // The torrent is surely not in qBittorrent: a list that was read lacks it (or there is no torrent at all).
  const gone = !hash || (f.listRead && !f.torrent);
  // Paused wins: with downloads paused the cleaner does nothing, the disk or not.
  const waits = (diskToo: boolean): { waits?: Waits } => (f.cleaner.paused ? { waits: 'resume' } : diskToo && f.cleaner.diskAway ? { waits: 'disk' } : {});
  if (f.records.some((r) => IMPORT.test(r.trackedDownloadState ?? ''))) return importVerdict(f, hash, byIndexer, gone, waits, now);
  if (f.records.some((r) => r.trackedDownloadState === 'downloading')) {
    // R1, R2: qBittorrent says stalled and nobody in the whole swarm has it (the cleaner's own "dead" test reads
    // the same two facts). Anything else a download reports, its engine's warnings included, says nothing.
    if (!hash) return undefined;
    if (!f.listRead) return null;
    const t = f.torrent;
    if (!t || t.state !== 'stalledDL' || (t.num_complete ?? 0) !== 0) return undefined;
    if (t.progress >= dropFrom() && !byIndexer && f.trackers === null) return null;
    return keptFromReplace(siteRecord?.indexer ?? undefined, f.trackers, t.progress) ? { note: 'noSourcesPrivate' } : { note: 'noSources', ...waits(false) };
  }
  return undefined;
}

function importVerdict(f: QueueFacts, hash: string | undefined, byIndexer: boolean, gone: boolean, waits: (diskToo: boolean) => { waits?: Waits }, now: number): Verdict {
  // A private site's download that has not seeded what its site asks: its card offers neither Cancel nor another version.
  // The same while that cannot be told (review, Dec 9: "unknown" does not offer a cancel): its torrent's row not read,
  // or the site's or not not known. Only a torrent surely gone, or one known to be public, or one that has seeded, is
  // free. With no private site installed nothing is owed, and nothing is unknown about it.
  const owes = sites().length > 0 && (byIndexer || f.trackers !== false) && !!hash && !gone && (!f.torrent || owing(f.torrent, f.memory)) ? { owes: true as const } : {};
  // Q1b (Dec 9): "Put each file in its own episode" ended short. Said before every row that reads the engine's
  // messages: after a file failed, the engine may have filled the emptied episode by the pack's numbers, and every
  // message then reads "already imported" or "not an upgrade" while one episode is in no library file. Only the owner
  // ends it (the sheet again). How many came in and which files did not. Also before Q1: a fake or upscale message
  // on such a pack must not read "the cleaner removes it" - the cleaner does not touch it while this holds.
  const short = endedShort(f) ? f.placed : undefined;
  if (short) {
    const names = short.notPlaced ?? [];
    return { need: 'packNumbering', episodes: short.missing ?? [], tried: true, ...(names.length && short.placed != null ? { placed: short.placed, of: short.files, names } : {}), ...owes };
  }
  // Q1: a fake or an upscale. The cleaner removes it - when it can tell the private site or not: with its torrent listed (it
  // asks the tracker list), or by what `fromSite` remembers; a torrent qBittorrent no longer has, not remembered,
  // is skipped for good.
  // A fake from a private site: the cleaner never deletes it (seeding rules); only the owner ends it (fakes.ts).
  if (f.records.some(fakeMessage) && (byIndexer || f.trackers === true)) return { need: 'fakePrivate' };
  if (f.junk.some((w) => w === 'fake' || w === 'upscale')) {
    // A fake is said as one: a program, not a video, removed and looked for again.
    if (!hash || f.torrent || f.trackers !== null) return { note: f.junk.includes('fake') ? 'fakeRemoves' : 'cleanerRemoves', ...waits(true) };
    if (!f.listRead) return null;
  }
  // Q2: every file already in the library (a show's): the cleaner lets it go, once its torrent is listed and the private site
  // or not is known.
  if (f.source === 'tv' && f.blockedButImported && f.records.some((r) => r.seriesId) && f.records.some((r) => r.episodeId != null)) {
    if (!f.listRead) return null;
    if (f.torrent) {
      const ofSite = byIndexer ? true : f.trackers;
      if (ofSite === null) return null;
      // What the card says beside it: how many files the library keeps joined, and what a private site's one still owes.
      const joined = lookAtFiles(f.records, episodesOf(f.records)).joined;
      const t = f.torrent;
      const duty = ofSite ? (t.progress >= 1 ? seedDuty().duty(dutyRow(t), f.memory) : null) : undefined;
      const seed = duty === undefined ? {} : { seed: !duty ? {} : duty.untilRatio ? { ratio: true as const } : { left: duty.minutesLeft } };
      const placed = f.placed?.checked === 'ok' ? { placed: f.placed.files } : {};
      // Put in place by title: that is what the card says came in (the joined count is part of it).
      return { note: 'cleanerReleases', ...waits(true), ...(joined && !('placed' in placed) ? { joined } : {}), ...placed, ...seed };
    }
  }
  // Q3: "not an upgrade" on every record of it.
  if (f.records.every(notAnUpgrade)) {
    if (byIndexer) {
      // The cleaner's junk loop skips a private site's download. Once seeded, the site's seeded-and-not-needed pass
      // removes it within half an hour when every check holds; until then, and when one does not, the owner can.
      if (gone) return { need: 'notUpgradeGone' };
      if (!f.torrent) return null;
      return owing(f.torrent, f.memory) ? { note: 'notUpgradeSeeding', ...seedOf(f.torrent, f.memory) } : { need: 'notUpgradePrivate' };
    }
    if (!hash) return { note: 'notUpgrade', ...waits(true) };
    if (f.torrent) {
      if (f.trackers === null) return null;
      // A private site's by its trackers: the cleaner lets it go from the queue, and the guard removes it once seeded.
      return f.trackers ? { note: 'notUpgradeSeeding', ...seedOf(f.torrent, f.memory) } : { note: 'notUpgrade', ...waits(true) };
    }
    // Not listed: the cleaner acts only on what `fromSite` remembers (else its tracker question fails for good).
    if (f.trackers === false) return { note: 'notUpgrade', ...waits(true) };
    if (!f.listRead) return null;
    return f.trackers === true ? { note: 'notUpgrade', ...waits(true) } : { need: 'notUpgradeGone' };
  }
  // A failed download (Q6): the engine removes it itself and looks again. Nothing below is about it.
  const blocked = f.records.filter((r) => BLOCKED.test(r.trackedDownloadState ?? ''));
  if (!blocked.length) return undefined;
  const msgs = blocked.flatMap(messagesOf);
  const text = msgs.join(' | ');
  // Q4: the title or episode cannot be told (no later row). A show's: only the owner.
  if (UNCLEAR.test(text)) return f.source === 'tv' ? { need: 'unclear' } : movieVerdict(f, blocked, now, waits);
  // Q5a: files not found that the cleaner rechecks (its own test, with the torrent in its list).
  if (blocked.some(lostFiles)) {
    if (!f.listRead) return null;
    if (f.torrent) return undefined;
  }
  // Q5b, Q5c: nobody rechecks it.
  if (gone && /does not exist/i.test(text)) return { need: 'filesGone' };
  if ((gone && /No files found are eligible/i.test(text)) || NO_VIDEO.test(text)) return { need: 'noVideo' };
  // Q7a: a show's pack numbered otherwise than the library (a two-part episode counted as one): the files the engine
  // refused are, by the titles in their names, episodes the library does not have from it. Named, and kept.
  if (f.source === 'tv') {
    const wrong = lookAtFiles(blocked, episodesOf(f.records)).misnumbered;
    // Put in place and checked `ok` with files left unsure: how many came (`partial` is said above, Q1b).
    // (A short record of an earlier version holds nothing; it is said here, as it always was.)
    if (wrong.length && f.placed?.checked === 'partial') return { need: 'packNumbering', episodes: f.placed.missing ?? [], tried: true, ...owes };
    if (wrong.length && f.placed?.checked === 'ok') return { need: 'packNumbering', episodes: wrong, placed: f.placed.files, ...owes };
    if (wrong.length) return { need: 'packNumbering', episodes: wrong, ...owes };
    // Q7a2 (Dec 9): the same pack with no title in any name, told by its own count. No episode can be named from its
    // names; the sheet shows where each file goes. Put in place with files left out: as above.
    if (f.counted) {
      if (f.placed?.checked === 'partial') return { need: 'packNumbering', episodes: f.placed.missing ?? [], tried: true, ...owes };
      if (f.placed?.checked === 'ok') return { need: 'packNumbering', episodes: [], placed: f.placed.files, ...owes };
      return { need: 'packNumbering', counted: true, ...owes };
    }
  }
  // Q7: a message no row knows. Carried by a blocked record itself, only the owner ends it; otherwise the messages
  // are on pending records (also beside a blocked record with no message), and the engine still tries the import
  // itself (an episode whose title is not known yet is imported once it is).
  if (blocked.some((r) => r.trackedDownloadState === 'importBlocked' && messagesOf(r).length)) {
    // A show's: the episodes of it that still have no file are named (the engine's reasons stay under "Details").
    const missing = f.source === 'tv' ? f.records.filter((r) => r.episode && r.episode.hasFile === false).map((r) => ({ season: r.episode!.seasonNumber, number: r.episode!.episodeNumber, title: r.episode!.title ?? '' })) : [];
    // The engine's own first reason goes into the card (Dec 9: "What is the problem? It is not explained"): the first
    // one given for a file that is a refusal (not "already imported", which is no problem), rather than the sentence
    // that only says some file was refused; that sentence when it is all there is.
    const reasons = blocked.filter((r) => r.trackedDownloadState === 'importBlocked').flatMap(messagesOf).map((m) => m.trim()).filter(Boolean);
    const first = reasons.find((m) => !GENERIC.test(m) && !/already imported/i.test(m)) ?? reasons.find((m) => GENERIC.test(m)) ?? reasons[0];
    const says = first ? { says: first.slice(0, 300) } : {};
    return missing.length ? { need: 'engineSays', episodes: missing, ...says, ...owes } : { need: 'engineSays', ...says, ...owes };
  }
  return msgs.length ? { note: 'enginePending' } : undefined;
}

/** An accepted import still blocked this long after is not the engine importing: it did not work. */
const IMPORT_GRACE_MS = 10 * 60_000;

/**
 * Q4b, a movie that cannot be told. The cleaner imports it itself only for a record its own filter takes
 * (`importsItself`), once per download per run of Core (`importMatchedById`, its junk stage: downloads not paused,
 * the library disk there). Its try still ahead (also right after a restart: it tries again) or under way: the note
 * that it will try. The engine accepted it a moment ago: the note that it was asked (no ending: nothing waits for a
 * resume or a disk any more). Anything else (a record it never tries, a try it gave up, an import the engine refused
 * or that did not end the block): only the owner.
 */
function movieVerdict(f: QueueFacts, blocked: QueueRecordFacts[], now: number, waits: (diskToo: boolean) => { waits?: Waits }): Verdict {
  if (!blocked.some((r) => importsItself(r))) return { need: 'unclearMovie' };
  const tried = f.movieImport;
  if (!tried) return { note: 'movieImport', ...waits(true) };
  if (tried.outcome === 'trying') return { note: 'movieImport' };
  if (tried.outcome === 'accepted' && now * 1000 - tried.at < IMPORT_GRACE_MS) return { note: 'movieImportSent' };
  return { need: 'unclearMovie' };
}
