import path from 'node:path';
import type { ArrClient } from './arr.ts';
import { seasonPlaceOpen } from './seasonopen.ts';
import { compareNumbering, isEngineOrder, plexLook } from './numbering.ts';
import { gather, LOOK_MS, MANUAL_KEY, running, saved, type Episode, type LookItem, type ManualRecord, type Store } from './manualimport.ts';

/**
 * "Put each file in its own episode" (Nov 28): the repair of a season pack numbered otherwise than the library. Such a
 * pack counts a two-part episode as one, so each later file is named one number lower than the library's list: its
 * "S07E10" is the library's E11. The shows engine imported most of its files into the wrong episodes and refused the
 * one whose number fell on a joined file - an episode that is then only in the pack (Home's `packNumbering`).
 *
 * Each file is matched to the episode whose TITLE its name carries (`matchByTitle`), never by its number. A file whose
 * title matches no episode, or two, is shown and never sent. A pack whose names carry no title at all (Dec 9) is read by
 * its own count instead, when that is certain (`packCount`: one file fewer than the season, one two-part story, and the
 * file at that story's number twice as long): its file N is then the library's N+1 after the story. What each sent file replaces is told from the library's
 * own file of that episode: the same size as a file of this pack is that file (the library's files of a pack are links
 * to it), else the title its scene name carries. A file is not sent when what it would replace cannot be told, or holds
 * an episode no other file of the plan brings back: nothing is lost.
 *
 * The engine's manual import runs no check of its own on the files it is given (Sonarr 4.0.20,
 * `ManualImportService.Execute`: `new ImportDecision(localEpisode)` with the episodes chosen, no rejection), so a file it
 * refused before ("already imported", "contains more episodes") goes in with the episode ids sent, replacing the
 * episode's file as an upgrade would. Sent as Copy (hardlinks): the torrent keeps its files and goes on seeding.
 *
 * One run at a time (`running`, shared with "Add to the library"); the intent is saved first (`imports.manual`, so Home
 * says "being added", and `imports.placed`, so what came in is checked afterwards, also after a restart:
 * `checkPlaced`, by the sizes of the library's files).
 *
 * The order of the files in the import (Dec 9, the owner's run of 13 files): replacing an episode's file deletes the
 * library's old file there, which is a link of another file of this pack. The engines see the disk through a shared
 * folder, and right after one name of a file is deleted the file's other name can read "No such file or directory" for
 * a moment. In the order of their numbers every file was imported right after its own link had been deleted, and one
 * failed that way: its target was already emptied, and the engine's own import of finished downloads then filled the
 * empty episode by the pack's numbers. So a file whose link an import deletes goes BEFORE that import (`sendOrder`).
 *
 * After the import has ended (`checkPlaced`), each file sent is looked for in its episodes. One that is not there is
 * sent again by itself, twice at most with a pause between (rule 7), after the plan was made again and still sends
 * that file to the same episodes (so a wrong file the engine put there meanwhile is replaced, and nothing is lost).
 * Then the record ends `ok` or `partial`, with how many came in and the names of the files that did not, and Home's
 * "being added" ends with it. While a placement is open or ended short, the download is never let go by the cleaner
 * (`placedSays`): its messages may all read "already imported" while an episode is in no library file.
 */

export const PLACED_KEY = 'imports.placed';
/** How long a placement's record is kept (its card's words read it). */
const KEEP_MS = 30 * 86_400_000;
/** An import still not seen this long after it was last sent did not happen as asked. */
export const PLACE_WAIT_MS = 15 * 60_000;
/** How many times a file that did not come in is sent again, by itself. */
export const RETRIES = 2;
/** The pause before a file is sent again (the shared folder needs a moment; the engine's own import runs meanwhile). */
export const RETRY_PAUSE_MS = 30_000;
/** An import whose command cannot be asked about counts as ended after this long with nothing seen. */
export const QUIET_MS = 3 * 60_000;
/** The records' version (`PlacedRecord.v`). */
const VERSION = 2;
/** An unchecked record older than this holds nothing any more (its check decides within an hour and a half at most). */
const OPEN_MAX_MS = 2 * 3_600_000;
/** A download not in the engine's queue this long has left it (one empty answer, as right after the engine starts, is not that). */
export const GONE_MS = 30 * 60_000;
/** How long a placement's records keep their download from being let go, by the clock alone. */
export const HOLD_MS = KEEP_MS;

const lastSendOf = (r: PlacedRecord) => Math.max(r.at, ...r.files.map((f) => (f.tries ? (f.triedAt ?? 0) : 0)));

/** The placement is still open: sent, and not decided yet (bounded: an old unchecked record is not "open"). */
export const isOpen = (r: PlacedRecord, now: number) => !r.checked && now - lastSendOf(r) < OPEN_MAX_MS;
/**
 * The record keeps its download from being let go or removed, and says so on its card (rule 7: each way has an end):
 * open, or ended short by this version's rules, not closed, and less than 30 days old by the clock.
 */
export const placedHolds = (r: PlacedRecord, now: number) => isOpen(r, now) || (r.checked === 'partial' && r.v === VERSION && !r.closed && now - r.at < HOLD_MS);

export type PlacedEpisode = { season: number; number: number; title: string };
export interface PlacedRecord {
  hash: string;
  seriesId: number;
  at: number;
  commandId?: number | null;
  /**
   * Each file sent. `name`, `season`: for the words about it. `tries`: how many times it was sent again by itself, with
   * when (`triedAt`) and that import's command (`tryCommand`); `given`: it cannot be sent again (the plan no longer
   * sends it to these episodes).
   */
  files: { path: string; name?: string; season?: number; size: number | null; episodeIds: number[]; tries?: number; triedAt?: number; tryCommand?: number | null; given?: true }[];
  /**
   * 2: written by a version that looks at a `partial` record again and ends it. A `partial` record with no `v` is from
   * before: it holds nothing (it would otherwise pin its download from the day of the update on).
   */
  v?: number;
  /**
   * A `partial` record that holds its download no more: `gone` (the download left the engine's queue, or its show left
   * the engine), `nothing` (the sheet, opened again, had nothing left to send). The card is free again.
   */
  closed?: 'gone' | 'nothing';
  /** Since when the download is not in the engine's queue (closed once that has lasted `GONE_MS`). */
  goneSince?: number;
  /** Every video of the pack was sent or already in its place (none left unsure or kept). */
  complete: boolean;
  /**
   * Checked: every sent file is now the file of its episodes (`ok`), or not all of them after the tries (`partial`).
   * `partial` is not final: it is looked at again at the cleaner's rounds and becomes `ok` when every file is in.
   */
  checked?: 'ok' | 'partial';
  /** `partial`: the episodes whose file is not the one sent. */
  missing?: PlacedEpisode[];
  /** Once checked: how many of the files sent are in their episodes, and the names of the ones that are not. */
  placed?: number;
  notPlaced?: string[];
}

const pe = (e: Episode): PlacedEpisode => ({ season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? '' });
const ie = (e: Episode) => ({ id: e.id, season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? null });

/** Words for a match: lower case, every sign a space. */
const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
/** A title's own words, and its part: "Salt and Iron (1)", "Salt and Iron, Part 1" → "salt and iron", 1. */
function titleCore(title: string): { core: string; part: number | null } {
  const m = /\((\d)\)\s*$/.exec(title) ?? /,?\s*part\s*(\d)\s*$/i.exec(title);
  return { core: words(m ? title.slice(0, m.index) : title).trim(), part: m ? Number(m[1]) : null };
}
/** The parts a name says ("Part 1", "Pt.2", "Parts 1 and 2"), and the name with them taken out. */
function partsOf(rest: string): { parts: number[]; text: string } {
  const parts: number[] = [];
  const text = rest.replace(/\b(?:parts?|pt)[ ._-]*(\d)(?:[ ._-]*(?:and|&|-)[ ._-]*(\d))?/gi, (_, a: string, b?: string) => {
    parts.push(Number(a), ...(b ? [Number(b)] : []));
    return ' ';
  });
  return { parts, text };
}

/** A release's tags: its resolution, source, codec, sound, streaming service and "proper" marks. Everything from the first one on is no title. */
const TAG = /(?:^|[ ._\-[(])(?:\d{3,4}[pi]|4k|uhd|web[ ._-]?dl|web[ ._-]?rip|hdtv|pdtv|sdtv|blu[ ._-]?ray|bdrip|brrip|dvdrip|remux|proper|repack|rerip|internal|x26[45]|h[ ._]?26[45]|hevc|xvid|avc|10bit|hdr(?:10)?|dv|dovi|ddp?(?:[ ._]?\d(?:[ ._]\d)?)?|dd\+(?:[ ._]?\d(?:[ ._]\d)?)?|e?ac3|aac(?:[ ._]?\d(?:[ ._]\d)?)?|atmos|truehd|dts|nf|amzn|atvp|dsnp|hmax|pcok|hulu|itunes)(?=$|[ ._\-\])])/i;
/**
 * The part of a name after its "SxxEyy" that can be a title (Nov 28 review): the release's tags and what follows them
 * (the group "-KiNGS", "-FLUX") are cut off, so a group or a tag is never read as an episode's title. With no tag, a last
 * "-GROUP" spelled as groups are (capitals after its first letter: "-NTb", "-KiNGS", "-GRP") is cut off too.
 */
function releaseTagsOff(rest: string): string {
  const t = TAG.exec(rest);
  if (t) return rest.slice(0, t.index);
  return rest.replace(/-[A-Za-z0-9]?[A-Za-z0-9]*[A-Z][A-Za-z0-9]*$/, (g) => (/^-[A-Z][a-z0-9]*$/.test(g) ? g : ''));
}

/**
 * The words of a name that can be a title (after its "SxxEyy", the release's tags and its extension taken off), and the
 * season its name says: what a tolerant comparison with an episode's title reads (engines/placeseason.ts). None: null.
 */
export function titleInName(name: string): { season: number; title: string } | null {
  const m = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})((?:[ ._&-]*e\d{1,3})*)/i.exec(name);
  if (!m) return null;
  const title = releaseTagsOff(name.slice(m.index + m[0].length).replace(/\.[a-z0-9]{2,4}$/i, '')).replace(/[._]+/g, ' ').replace(/^[\s-]+|[\s-]+$/g, '').trim();
  return title ? { season: Number(m[1]), title } : null;
}

/**
 * The episodes a file is, by the title in its name, among the episodes of the season its name says. Sure only when the
 * title words of one episode (or of the parts of one two-part story) are in the name after its "SxxEyy": none, or two
 * different titles, is unsure. A shorter title inside a longer one that also matched counts as the longer one.
 */
export function matchByTitle(name: string, episodes: Episode[]): { episodes: Episode[]; sure: boolean; titles?: number } {
  const m = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})((?:[ ._&-]*e\d{1,3})*)/i.exec(name);
  if (!m) return { episodes: [], sure: false };
  const season = Number(m[1]);
  const { parts, text } = partsOf(releaseTagsOff(name.slice(m.index + m[0].length).replace(/\.[a-z0-9]{2,4}$/i, '')));
  const rest = words(text);
  const hits = episodes.filter((e) => e.seasonNumber === season && e.title).map((e) => ({ e, ...titleCore(e.title!) })).filter((x) => x.core.replace(/ /g, '').length >= 2 && rest.includes(` ${x.core} `));
  if (!hits.length) return { episodes: [], sure: false, titles: 0 };
  const cores = [...new Set(hits.map((h) => h.core))].filter((c, _, all) => !all.some((o) => o !== c && o.includes(c)));
  // `titles`: two different titles in the name (a joined file of two stories): no tolerant reading may pick one of them.
  if (cores.length !== 1) return { episodes: [], sure: false, titles: cores.length };
  const story = hits.filter((h) => h.core === cores[0]);
  if (story.length === 1) return { episodes: [story[0].e], sure: true };
  // A two-part story: the parts the name says ("Part 1", "Parts 1 and 2"), or, with no part named, the numbers it says
  // when they are exactly the story's ("S07E09&E10.Salt.and.Iron": the library's joined file).
  const numbers = [Number(m[2]), ...[...m[3].matchAll(/e(\d{1,3})/gi)].map((x) => Number(x[1]))];
  if (!parts.length && numbers.length === story.length && story.every((h) => numbers.includes(h.e.episodeNumber))) return { episodes: story.map((h) => h.e).sort((a, b) => a.episodeNumber - b.episodeNumber), sure: true };
  const chosen = parts.length ? story.filter((h) => h.part !== null && parts.includes(h.part)) : [];
  if (!chosen.length || (parts.length && chosen.length !== new Set(parts).size)) return { episodes: [], sure: false };
  return { episodes: chosen.map((h) => h.e).sort((a, b) => a.episodeNumber - b.episodeNumber), sure: true };
}

/**
 * A file of a torrent in the download program, by its name (without folders) and size: what a library file with no name
 * evidence is told by (Nov 28, the owner's season). The library's files of a pack are hard links to its files, so the
 * same size in bytes; the torrent's file name carries the title.
 */
export type TorrentFile = {
  name: string;
  size: number;
  /** The torrent it is a file of (a missing episode is brought from it: engines/placeseason.ts). */
  hash?: string;
  /** Its path inside the torrent, folders included ("Sample/…"), and how much of it is downloaded (1 = whole). */
  path?: string;
  progress?: number;
  /**
   * Where the file lies as the engines see it (the download program's save folder joined with its path in the torrent:
   * the download program and the shows engine see the library under the same paths). A season pack still seeding but
   * already let go by the shows engine's queue is looked at by this folder (engines/placeseason.ts).
   */
  enginePath?: string;
};
/** The files of the torrents whose names carry the show's name (null: the download program did not answer them all). */
export type TorrentAsk = (show: string) => Promise<TorrentFile[] | null>;
/**
 * Size in bytes → the names of the torrent files of that size; and (`counted`, `sizeIndex` given the show's episodes) the
 * episodes a file of a season pack holds by the pack's own count, when its name carries no title (`packCount`).
 */
export type SizeIndex = Map<number, string[]> & { counted?: Map<string, Episode[]> };
const countKey = (size: number, name: string) => `${size}|${name}`;
export function sizeIndex(files: TorrentFile[] | null | undefined, eps?: Episode[] | null): SizeIndex {
  const out: SizeIndex = new Map();
  for (const f of files ?? []) if (f.size > 0) out.set(f.size, [...(out.get(f.size) ?? []), f.name.split('/').pop() ?? f.name]);
  if (eps?.length) {
    const counted = packCount(files ?? [], eps);
    if (counted.size) out.counted = counted;
  }
  return out;
}

const VIDEO = /\.(?:mkv|mp4|m4v|avi|ts|mov|wmv)$/i;
/** How much longer than its pack's other files the joined two-part story's file must be (it is two episodes long). */
export const JOINED_LONGER = 1.5;
/**
 * A season pack read by its own count (Nov 29, the owner's season: a 480p pack whose names carry no title at all,
 * "Show.S01E02.iNTERNAL.MULTi.480p.WEB…"). Only when every one of these holds:
 *  - the pack's videos of one season are numbered 1..M, each once, one number per name (no sample, no "E01E02");
 *  - the shows engine's season has M+1 episodes, numbered 1..M+1, with exactly one two-part story (two neighbours of
 *    the same title, parts 1 and 2): the pack counts that story as one;
 *  - the pack's file at that story's first number is at least `JOINED_LONGER` times the middle size of its other files:
 *    it is the joined story. A pack split another way with its last episode simply missing has no such file;
 *  - every name of the pack that does carry a title says the episode the count gives it.
 * Then the file at the story's number holds both parts, an earlier one its own number, a later one the next number.
 * Anything else: nothing told (the key is the file's size and name, as the size index has them).
 */
export function packCount(files: TorrentFile[], eps: Episode[]): Map<string, Episode[]> {
  const out = new Map<string, Episode[]>();
  const groups = new Map<string, { name: string; size: number; season: number; number: number }[]>();
  for (const f of files) {
    const name = f.name.split('/').pop() ?? f.name;
    if (!VIDEO.test(name) || /(?:^|[^a-z])sample(?:[^a-z]|$)/i.test(f.path ?? f.name) || !(f.size > 0)) continue;
    const m = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})(?![ ._-]*e\d)(?!\d)/i.exec(name);
    if (!m || /(?:^|[^a-z0-9])s\d{1,2}[ ._-]?e\d{1,3}[ ._&-]*e\d/i.test(name)) continue;
    const key = `${f.hash ?? ''}|${Number(m[1])}`;
    groups.set(key, [...(groups.get(key) ?? []), { name, size: f.size, season: Number(m[1]), number: Number(m[2]) }]);
  }
  for (const g of groups.values()) {
    const season = g[0].season;
    const M = g.length;
    if (M < 3 || new Set(g.map((x) => x.number)).size !== M || g.some((x) => x.number < 1 || x.number > M)) continue;
    const own = eps.filter((e) => e.seasonNumber === season && e.episodeNumber >= 1).sort((a, b) => a.episodeNumber - b.episodeNumber);
    if (own.length !== M + 1 || own.some((e, i) => e.episodeNumber !== i + 1)) continue;
    const stories = own.slice(0, -1).filter((e, i) => {
      const a = e.title ? titleCore(e.title) : null;
      const b = own[i + 1].title ? titleCore(own[i + 1].title!) : null;
      return !!a && !!b && a.part === 1 && b.part === 2 && a.core === b.core && a.core.length >= 2;
    });
    if (stories.length !== 1) continue;
    const first = stories[0].episodeNumber;
    const joined = g.find((x) => x.number === first)!;
    const others = g.filter((x) => x !== joined).map((x) => x.size).sort((a, b) => a - b);
    const middle = others[Math.floor(others.length / 2)];
    if (!(joined.size >= JOINED_LONGER * middle)) continue;
    const holds = (n: number): Episode[] => (n < first ? [own[n - 1]] : n === first ? [own[n - 1], own[n]] : [own[n]]);
    const key = (xs: Episode[]) => xs.map((e) => e.id).sort().join(',');
    // A name that carries a title must say what the count says, or the count is not the pack's.
    if (g.some((x) => {
      const m = matchByTitle(x.name, eps);
      return m.sure && key(m.episodes) !== key(holds(x.number));
    })) continue;
    for (const x of g) {
      const k = countKey(x.size, x.name);
      const prior = out.get(k);
      // The same file seeded twice with two readings: neither.
      out.set(k, prior && key(prior) !== key(holds(x.number)) ? [] : holds(x.number));
    }
  }
  for (const [k, v] of out) if (!v.length) out.delete(k);
  return out;
}
/**
 * The episodes a library file holds by its size: every torrent file of exactly that size must carry the same single
 * title (one match, or copies of one: a torrent seeded twice), by its name or by its pack's count (`byCount`). None, or
 * two different titles: nothing told.
 */
export function titleBySize(size: number | null | undefined, sizes: SizeIndex | null | undefined, eps: Episode[]): { holds: Episode[]; name: string; byCount?: true } | null {
  if (!size || !sizes) return null;
  const names = sizes.get(size) ?? [];
  if (!names.length) return null;
  const reads = names.map((n) => {
    const m = matchByTitle(n, eps);
    if (m.sure) return { n, holds: m.episodes, counted: false };
    const c = sizes.counted?.get(countKey(size, n));
    return c ? { n, holds: c, counted: true } : null;
  });
  if (reads.some((r) => !r)) return null;
  const key = (xs: Episode[]) => xs.map((e) => e.id).sort().join(',');
  if (new Set(reads.map((r) => key(r!.holds))).size !== 1) return null;
  return { holds: reads[0]!.holds, name: reads[0]!.n, ...(reads.some((r) => r!.counted) ? { byCount: true as const } : {}) };
}
/** How long the download program is asked for the show's torrents and their files, all of it. */
export const TORRENTS_ASK_MS = 20_000;
/** More torrents of one show than this are not asked file by file (the sheet must answer in time): no size evidence. */
const TORRENTS_MAX = 40;
type QbitFiles = { torrents: (timeoutMs?: number) => Promise<unknown[]>; files: (hash: string) => Promise<{ name: string; size?: number; progress?: number }[]> };
/**
 * The files of the torrents whose names start with the show's name ("Made.Up.Show.S01…" for "Made Up Show (2001)"),
 * followed straight by a season or episode mark ("S01", "S01E06", "1x05", "Season") or a year: never more words (a
 * spin-off, "Made.Up.Show.Beyond.S01", is another show; review, Nov 29). Read whole or not at all (rule 6): with one
 * torrent's list missing, a size could look single when it is not.
 */
export async function torrentFilesOf(q: QbitFiles, show: string, ms = TORRENTS_ASK_MS): Promise<TorrentFile[] | null> {
  // The show's words without a leading "The": a torrent's name must START with them (after its own optional "The"), so
  // "Not.Other.Show" or a site's other show whose name merely contains them is not read.
  const want = words(show.replace(/\([^)]*\)/g, ' ')).trim().replace(/^the /, '');
  if (want.replace(/ /g, '').length < 2) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  const read = async (): Promise<TorrentFile[] | null> => {
    const rows = (await q.torrents(ms).catch(() => null)) as { hash?: string; name?: string; save_path?: string }[] | null;
    if (!Array.isArray(rows)) return null;
    const NEXT = /^ (?:s\d{1,2}(?:e\d{1,3})*|\d{1,2}x\d{1,3}|season|(?:19|20)\d\d) /;
    const ours = (name: string) => [` ${want} `, ` the ${want} `].some((p) => words(name).startsWith(p) && NEXT.test(words(name).slice(p.length - 1)));
    const mine = rows.filter((r) => r.hash && r.name && ours(r.name));
    if (mine.length > TORRENTS_MAX) return null;
    const lists = await Promise.all(mine.map((r) => q.files(r.hash!).catch(() => null)));
    if (lists.some((l) => !Array.isArray(l))) return null;
    return lists.flatMap((l, i) => l!.filter((f) => typeof f.size === 'number' && f.size > 0).map((f) => ({ name: f.name.split('/').pop() ?? f.name, size: f.size!, hash: mine[i].hash!.toLowerCase(), path: f.name, ...(typeof f.progress === 'number' ? { progress: f.progress } : {}), ...(mine[i].save_path?.startsWith('/') ? { enginePath: path.posix.join(mine[i].save_path!, f.name) } : {}) })));
  };
  return Promise.race([read(), late]).finally(() => clearTimeout(timer));
}

type EpisodeFile = { id: number; size?: number; sceneName?: string | null };
/** A record of the engine's history of a show, as far as it is read (its keys camel-cased by the engine). */
export type ImportRecord = { sourceTitle?: string; data?: { fileId?: string; FileId?: string; droppedPath?: string; DroppedPath?: string } };

/**
 * The names each library file was imported under, by its id: the dropped file's name, and the record's title. Read from
 * the files' own import records (`/history/series?seriesId=&eventType=3`); also read by the report's "Seasons whose
 * files may sit in the wrong episodes" (engines/shiftedseasons.ts).
 */
export function importedNames(imports: ImportRecord[] | null | undefined): Map<number, string[]> {
  const importedAs = new Map<number, string[]>();
  for (const r of Array.isArray(imports) ? imports : []) {
    const id = Number(r.data?.fileId ?? r.data?.FileId);
    if (!Number.isInteger(id) || id <= 0) continue;
    const dropped = (r.data?.droppedPath ?? r.data?.DroppedPath ?? '').split('/').pop() ?? '';
    importedAs.set(id, [...(importedAs.get(id) ?? []), ...[dropped, r.sourceTitle ?? ''].filter(Boolean)]);
  }
  return importedAs;
}
export type PlaceState = 'send' | 'inPlace' | 'unsure' | 'kept';
export interface PlaceFile {
  path: string;
  name: string;
  size: number | null;
  /** The episodes its title says (empty when unsure). */
  to: ReturnType<typeof ie>[];
  /** The number its name says ("S07E10"), as written. */
  named: string | null;
  state: PlaceState;
  /** For a file sent: per episode, what the library's file there holds now (`holds` empty: no file; null: not told). */
  /** `aside`: the file there is set aside by the owner's choice (kept on the disk, not imported: engines/placeseason.ts). */
  replaces: { episode: ReturnType<typeof ie>; holds: PlacedEpisode[] | null; aside?: true }[];
  /** The engine's own words about the file (its rejections), as it gave them. */
  engineSays: string | null;
  /** Why it is `unsure` or `kept`, in plain English for Core's log and the report (the sheet says it in its own words). */
  why?: string;
  /** Held back (`kept`) because Plex already shows it as the episode its title names (`plexHeld`). */
  plexRight?: true;
  /**
   * Its name carries no title: the episodes it goes to are told by its pack's own count (a two-part story counted as
   * one, `packCount`), never by its number alone.
   */
  byCount?: true;
  /** `unsure` because its name carries no title and the pack's count does not tell it for sure. */
  noTitle?: true;
}
export interface PlaceProposal {
  kind: 'tv';
  hash: string;
  title: string | null;
  files: PlaceFile[];
  /** The seasons held back whole: Plex already shows each of their files as its own episode. */
  plexHeld: number[];
  /** Plex could not be asked (not set up, not found, or no answer): the plan is made without it. */
  plexUnknown?: true;
  /** Plex was set to count like the shows engine and has not renumbered the show yet: asked again in a few minutes. */
  plexRenumbering?: true;
}

/** An episode as Plex numbers it: its season, its number there, its title, and the sizes of its files. */
export type PlexEpisode = { season: number; index: number; title: string; sizes: number[] };
/**
 * Plex's own numbering of a show (null: it cannot be asked, or does not have the show). Given by the route, which
 * knows how to reach Plex; this file knows only the question. Its answer must come within the sheet's time.
 */
export type PlexAsk = (show: { tvdbId: number | null; title: string | null; year: number | null }) => Promise<(PlexEpisode[] & { ordering?: string | null }) | null>;
/** How long the sheet waits for Plex: a request away from home is cut at 100 seconds, and the engine is asked too. */
export const PLEX_ASK_MS = 20_000;
export type PlaceAnswer = { ok: true; proposal: PlaceProposal } | { ok: false; why: 'gone' | 'no_title' | 'no_files' | 'unknown' };

type Planned =
  | {
      ok: true;
      proposal: PlaceProposal;
      seriesId: number;
      downloadId: string;
      items: Map<string, LookItem>;
      /** For a file to send: the other files of the pack whose link in the library its import deletes (`sendOrder`). */
      unlinks: Map<string, string[]>;
    }
  | { ok: false; why: 'gone' | 'no_title' | 'no_files' | 'unknown' };

/**
 * The order of the files in one import: a file whose link in the library another file's import deletes goes before
 * that file, so no file is read right after one of its names was deleted. Otherwise the plan's own order; files that
 * wait on each other in a ring (two files that swap places) keep it too, since no order helps them.
 */
export function sendOrder<F extends { path: string }>(sending: F[], unlinks: Map<string, string[]>): F[] {
  const left = [...sending];
  const out: F[] = [];
  while (left.length) {
    const waiting = new Set(left.map((f) => f.path));
    // Free: every file whose link it deletes is already in the import before it (or is not sent at all).
    const i = left.findIndex((f) => (unlinks.get(f.path) ?? []).every((p) => p === f.path || !waiting.has(p)));
    out.push(...left.splice(i < 0 ? 0 : i, 1));
  }
  return out;
}

async function plan(engine: Pick<ArrClient, 'get'>, hash: string, plex?: PlexAsk): Promise<Planned> {
  const g = await gather(engine, 'tv', hash);
  if (!g.ok) return g;
  const [eps, efiles, imports] = await Promise.all([
    engine.get<Episode[]>(`/episode?seriesId=${g.id}`, LOOK_MS).catch(() => null),
    engine.get<EpisodeFile[]>(`/episodefile?seriesId=${g.id}`, LOOK_MS).catch(() => null),
    // The library files' own import records (eventType 3, "downloadFolderImported"): the file each was imported from.
    // Not answered: only that way of telling is missing (such a library file is then not told, and nothing is lost).
    engine.get<ImportRecord[]>(`/history/series?seriesId=${g.id}&eventType=3`, LOOK_MS).catch(() => null),
  ]);
  if (!eps || !efiles) return { ok: false, why: 'unknown' };
  const fileOf = new Map(efiles.map((f) => [f.id, f]));
  const importedAs = importedNames(imports);
  // The pack read by its own count: only its own videos, as the engine lists them (no sample is among them).
  const counted = packCount(g.proposal.files.filter((f) => f.size != null).map((f) => ({ name: f.name, size: f.size!, hash: hash.toLowerCase() })), eps);
  const files: PlaceFile[] = g.proposal.files.map((f): PlaceFile => {
    const item = g.items.get(f.path);
    const match = matchByTitle(f.name, eps);
    const named = /s\d{1,2}[ ._-]?e\d{1,3}/i.exec(f.name)?.[0].toUpperCase() ?? null;
    const says = (item?.rejections ?? []).map((r) => r.reason ?? '').filter(Boolean).join('; ') || null;
    const line = { path: f.path, name: f.name, size: f.size, named, replaces: [], engineSays: says };
    if (match.sure) return { ...line, to: match.episodes.map(ie), state: 'send' };
    // A name with no title at all (Dec 9, the owner's season: "Show.S01E02.iNTERNAL.480p…"): the pack's own count tells
    // it, with the certainty the check of shifted seasons asks (`packCount`), or nothing does and it is not sent.
    const bare = match.titles === 0;
    const told = bare && f.size != null ? counted.get(countKey(f.size, f.name.split('/').pop() ?? f.name)) : undefined;
    if (told) return { ...line, to: told.map(ie), state: 'send', byCount: true };
    return { ...line, to: [], state: 'unsure', ...(bare ? { noTitle: true as const, why: "its name carries no episode title, and the pack's own count does not tell for sure which episode it is" } : { why: 'its name matches no episode title of its season, or more than one' }) };
  });
  // What the library's file of an episode holds: one of this pack's files (same size), else its scene name's title.
  const holdsOf = (e: Episode): PlacedEpisode[] | null | 'this' => {
    if (!e.hasFile || !e.episodeFileId) return [];
    const lib = fileOf.get(e.episodeFileId);
    if (!lib) return null;
    const same = files.filter((f) => f.size != null && f.size === lib.size);
    if (same.length === 1) return same[0].state === 'unsure' ? null : same[0].to.map((x) => eps.find((y) => y.id === x.id)!).map(pe);
    if (same.length > 1) return null;
    // Its scene name, else the names it was imported under (a release named with no quality or group has no scene name).
    for (const n of [lib.sceneName ?? '', ...(importedAs.get(lib.id) ?? [])].filter(Boolean)) {
      const byName = matchByTitle(n, eps);
      if (byName.sure) return byName.episodes.map(pe);
    }
    return null;
  };
  const label = (x: { season: number; number: number }) => `S${String(x.season).padStart(2, '0')}E${String(x.number).padStart(2, '0')}`;
  const unlinks = new Map<string, string[]>();
  for (const f of files) {
    if (f.state !== 'send') continue;
    const targets = f.to.map((x) => eps.find((e) => e.id === x.id)!);
    const holds = targets.map((e) => {
      const lib = e.hasFile && e.episodeFileId ? fileOf.get(e.episodeFileId) : undefined;
      return lib && f.size != null && lib.size === f.size ? 'this' : holdsOf(e);
    });
    const key = (xs: PlacedEpisode[]) => xs.map((x) => `${x.season}:${x.number}`).sort().join(',');
    const want = key(targets.map(pe));
    // Already in its place: the library's file of each of its episodes is this file, or holds exactly these episodes.
    if (holds.every((h) => h === 'this' || (Array.isArray(h) && h.length && key(h) === want))) {
      f.state = 'inPlace';
      continue;
    }
    f.replaces = targets.map((e, i) => ({ episode: ie(e), holds: holds[i] === 'this' ? [pe(e)] : (holds[i] as PlacedEpisode[] | null) }));
    // The library's file there is a link of another file of this pack (the same size): this import deletes that link.
    for (const e of targets) {
      const lib = e.hasFile && e.episodeFileId ? fileOf.get(e.episodeFileId) : undefined;
      const same = lib ? files.filter((x) => x !== f && x.size != null && x.size === lib.size) : [];
      if (same.length === 1) unlinks.set(f.path, [...(unlinks.get(f.path) ?? []), same[0].path]);
    }
  }
  // Two files to one episode: neither is sure (asked before what is lost, which counts only sure files).
  const count = new Map<number, number>();
  for (const f of files.filter((x) => x.state === 'send' || x.state === 'inPlace')) for (const e of f.to) count.set(e.id, (count.get(e.id) ?? 0) + 1);
  for (const f of files) {
    if ((f.state === 'send' || f.state === 'inPlace') && f.to.some((e) => (count.get(e.id) ?? 0) > 1)) {
      f.state = 'unsure';
      f.why = 'another file of the pack goes to the same episode';
    }
  }
  // Plex's numbering (Nov 28): a season the shows engine numbers with a two-part story as two episodes, while the pack
  // and Plex count it as one. When Plex already shows each file to be sent as the episode its title names (found by its
  // size, under that title), moving the files to the engine's numbers would put Plex out of step: the whole season is
  // held back. Plex not asked, or not proving it for every file: the plan stays as it is.
  const plexSays = await plexNumbering(engine, g.id, files, plex, { eps });
  for (const f of files) {
    if (f.state === 'send' && plexSays.held.includes(f.to[0]?.season)) {
      f.state = 'kept';
      f.plexRight = true;
      f.why = 'Plex already shows this file as the episode its title names: moving it would put Plex out of step';
    }
  }
  // Nothing is lost: a file is kept back when what it replaces cannot be told, or holds an episode no file of the plan
  // (sent with it in the same import, or already in its place) brings back. Asked again after each one kept (keeping one
  // may leave another's replaced episode uncovered).
  for (let changed = true; changed; ) {
    changed = false;
    const brought = new Set(files.filter((f) => f.state === 'send' || f.state === 'inPlace').flatMap((f) => f.to.map((e) => `${e.season}:${e.number}`)));
    for (const f of files.filter((x) => x.state === 'send')) {
      const unknown = f.replaces.find((r) => r.holds === null);
      const lost = f.replaces.flatMap((r) => r.holds ?? []).find((h) => !brought.has(`${h.season}:${h.number}`));
      if (unknown || lost) {
        f.state = 'kept';
        f.why = unknown
          ? `the library's file of ${label(unknown.episode)} could not be told: not one of this pack's files by size, and no scene name and no import record whose name carries a title`
          : `it would replace the library's only copy of ${label(lost!)}, which no file of the plan brings back`;
        changed = true;
      }
    }
  }
  return { ok: true, proposal: { kind: 'tv', hash: hash.toLowerCase(), title: g.proposal.title, files, plexHeld: plexSays.held, ...(plexSays.unknown ? { plexUnknown: true as const } : {}), ...(plexSays.renumbering ? { plexRenumbering: true as const } : {}) }, seriesId: g.id, downloadId: g.downloadId, items: g.items, unlinks };
}

/**
 * The seasons whose files to send Plex already shows rightly: every such file of the season is in Plex (by its size),
 * under the title it holds (the shared comparison, engines/numbering.ts `plexLook`, the same as the report's). Plex
 * silent, or the show not found there: `unknown`, and nothing is held.
 *
 * Plex set to count like the shows engine (`ordering` 'tvdbAiring' or 'aired', Nov 29: "Count them the same way"): what it shows is
 * compared in that NEW order. While it has not renumbered yet (its titles still stand at other numbers than the
 * engine's), the season is `renumbering`: not known, so nothing is held back because Plex matched the old order, and
 * nothing moves either until Plex has caught up.
 */
export async function plexNumbering(engine: Pick<ArrClient, 'get'>, seriesId: number, files: Pick<PlaceFile, 'state' | 'to' | 'size' | 'name'>[], plex?: PlexAsk, o: { eps?: Episode[]; at?: (f: Pick<PlaceFile, 'name' | 'size'>) => number[] } = {}): Promise<{ held: number[]; unknown: boolean; renumbering?: true }> {
  const sending = files.filter((f) => f.state === 'send' && f.to.length);
  if (!sending.length) return { held: [], unknown: false };
  if (!plex) return { held: [], unknown: true };
  const show = await engine.get<{ tvdbId?: number; title?: string; year?: number }>(`/series/${seriesId}`, LOOK_MS).catch(() => null);
  if (!show) return { held: [], unknown: true };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), PLEX_ASK_MS)));
  const eps = await Promise.race([plex({ tvdbId: show.tvdbId ?? null, title: show.title ?? null, year: show.year ?? null }).catch(() => null), late]).finally(() => clearTimeout(timer));
  if (!eps) return { held: [], unknown: true };
  const seasons = [...new Set(sending.map((f) => f.to[0].season))];
  if (isEngineOrder(eps.ordering)) {
    const engineEps = o.eps ?? (await engine.get<Episode[]>(`/episode?seriesId=${seriesId}`, LOOK_MS).catch(() => null));
    if (!engineEps) return { held: [], unknown: true };
    const cmp = compareNumbering(engineEps, eps);
    if (seasons.some((s) => cmp.find((x) => x.season === s)?.differs)) return { held: [], unknown: true, renumbering: true };
  }
  const held: number[] = [];
  for (const season of seasons) {
    const right = sending
      .filter((f) => f.to[0].season === season)
      .every((f) => plexLook({ name: f.name, size: f.size, at: o.at?.(f) ?? [], holds: f.to.map((e) => ({ number: e.number, title: e.title ?? '' })) }, season, eps) === 'right');
    if (right) held.push(season);
  }
  return { held, unknown: false };
}

/** The sheet's lines: each file with the episode its title says, and what it replaces. Nothing is sent. */
export async function placeProposal(engine: Pick<ArrClient, 'get'>, hash: string, log: (m: string) => void = () => {}, plex?: PlexAsk, store?: Store): Promise<PlaceAnswer> {
  const p = await plan(engine, hash, plex);
  // A placement of this download that ended short, and the sheet now has nothing to send (what was out came in, or
  // the plan no longer sends it: it would lose something, or cannot be told): the record is looked at again, and if
  // it is still short it is closed. "Tap to try again" over a sheet with no OK would be a card with no way out.
  if (store && p.ok && !p.proposal.files.some((f) => f.state === 'send')) {
    const rec = placedOf(store, hash);
    if (rec?.checked === 'partial' && placedHolds(rec, Date.now()) && (await checkPlaced(engine, store, hash)) === 'partial') {
      store.set(PLACED_KEY, (store.get<PlacedRecord[]>(PLACED_KEY) ?? []).map((r) => (r.hash === rec.hash && r.at === rec.at && r.checked === 'partial' ? { ...r, closed: 'nothing' as const } : r)));
      log(`Put each file in its own episode: the placement that ended short (${(rec.notPlaced ?? []).join(', ') || 'some files'}) has nothing left that can be sent: closed, the download is judged by the engine's own words again`);
    }
  }
  if (!p.ok) {
    log(`Put each file in its own episode: no sheet (${p.why})`);
    return p;
  }
  // Each file's line, as the sheet shows it, with the reason for one held back: what the report needs to tell why.
  const to = (f: PlaceFile) => f.to.map((e) => `S${String(e.season).padStart(2, '0')}E${String(e.number).padStart(2, '0')}`).join('+') || '?';
  const n = (st: PlaceState) => p.proposal.files.filter((f) => f.state === st).length;
  log(`Put each file in its own episode: ${p.proposal.files.length} file(s) - ${n('send')} to send, ${n('inPlace')} in place, ${n('unsure')} unsure, ${n('kept')} held back: ${p.proposal.title ?? p.proposal.hash}`);
  if (p.proposal.plexHeld.length) log(`  Plex already shows season(s) ${p.proposal.plexHeld.join(', ')} rightly, each file as the episode its title names: held back whole, so Plex stays in step`);
  if (p.proposal.plexUnknown) log('  Plex could not be asked how it numbers these episodes: planned without it');
  for (const f of p.proposal.files) log(`  ${f.name} → ${to(f)}${f.byCount ? " (by the pack's own count)" : ''}: ${f.state}${f.replaces.length ? ` (replaces: ${f.replaces.map((r) => `${r.episode.season}x${r.episode.number} holds ${r.holds === null ? 'not told' : r.holds.map((h) => `${h.season}x${h.number}`).join('+') || 'nothing'}`).join(', ')})` : ''}${f.why ? ` - ${f.why}` : ''}`);
  return { ok: true, proposal: p.proposal };
}

export type PlaceConfirm = { ok: true; files: number; already?: true } | { ok: true; gone: true } | { ok: false; why: 'unknown' | 'no_title' | 'no_files' | 'changed' | 'refused' | 'busy' };

/** One file of a ManualImport command, with the episodes the plan gives it. */
const importFile = (p: Extract<Planned, { ok: true }>, f: PlaceFile) => {
  const item = p.items.get(f.path)!;
  const ids = f.to.map((e) => e.id);
  return { path: item.path, seriesId: p.seriesId, episodeIds: ids, quality: item.quality, languages: item.languages, releaseGroup: item.releaseGroup, indexerFlags: item.indexerFlags ?? 0, downloadId: p.downloadId, releaseType: ids.length > 1 ? 'multiEpisode' : 'singleEpisode' };
};

/**
 * The owner's OK for exactly the files the sheet said would be sent (`paths`). Everything is read again (rule 3) and
 * planned again; a plan that differs sends nothing (`changed`). Then the intent is saved, and one ManualImport command
 * is sent, as Copy, with each file's episode ids, in the order of `sendOrder`.
 */
export async function placeConfirm(engine: Pick<ArrClient, 'get' | 'post'>, store: Store, hash: string, paths: string[], log: (m: string) => void, plex?: PlexAsk): Promise<PlaceConfirm> {
  const key = hash.toLowerCase();
  if (running.has(key)) return { ok: false, why: 'busy' };
  running.add(key);
  // What this OK saved and has not sent yet: taken back if anything of CineHarbor's own fails before the engine has the
  // command (a record left behind would say "being added" for an import that was never asked for).
  let mine: number | null = null;
  const takeBack = (at: number) => {
    store.set(MANUAL_KEY, saved(store).filter((r) => !(r.hash === key && r.at === at)));
    store.set(PLACED_KEY, (store.get<PlacedRecord[]>(PLACED_KEY) ?? []).filter((r) => !(r.hash === key && r.at === at)));
  };
  try {
    const now = Date.now();
    // Already on its way: while its placement is open (a try may be running, up to an hour and a half after the OK),
    // not only for the first fifteen minutes; a second OK would send files beside a try.
    const open = placedOf(store, key);
    if (open && isOpen(open, now)) return { ok: true, files: open.files.length, already: true };
    const sent = saved(store).find((r) => r.hash === key && now - r.at < PLACE_WAIT_MS);
    if (sent) return { ok: true, files: sent.files, already: true };
    if (!paths.length) return { ok: false, why: 'no_files' };
    const p = await plan(engine, key, plex);
    if (!p.ok) return p.why === 'gone' ? { ok: true, gone: true } : { ok: false, why: p.why };
    // The show's library files may be in a holding folder of "put each file in its own episode" from its page
    // (engines/placeseason.ts): its episodes are not changed from here until that run has ended.
    if (seasonPlaceOpen((k) => store.get(k), p.seriesId)) return { ok: false, why: 'busy' };
    const planned = p.proposal.files.filter((f) => f.state === 'send');
    const same = planned.length === new Set(paths).size && planned.every((f) => paths.includes(f.path));
    if (!same) return { ok: false, why: 'changed' };
    const sending = sendOrder(planned, p.unlinks);
    const files = sending.map((f) => importFile(p, f));
    // The intent first (rule 1): Home says "being added", and what came in is checked even after a restart.
    const rec: ManualRecord = { hash: key, kind: 'tv', at: now, files: files.length, commandId: null };
    mine = now;
    store.set(MANUAL_KEY, [...saved(store).filter((r) => r.hash !== key && now - r.at < 24 * 3_600_000), rec]);
    const placed: PlacedRecord = { hash: key, seriesId: p.seriesId, at: now, v: VERSION, commandId: null, files: sending.map((f) => ({ path: f.path, name: f.name.split('/').pop() ?? f.name, season: f.to[0]?.season, size: f.size ?? null, episodeIds: f.to.map((e) => e.id) })), complete: p.proposal.files.every((f) => f.state === 'send' || f.state === 'inPlace') };
    store.set(PLACED_KEY, [...(store.get<PlacedRecord[]>(PLACED_KEY) ?? []).filter((r) => r.hash !== key && now - r.at < KEEP_MS), placed]);
    const cmd = await engine.post<{ id?: number }>('/command', { name: 'ManualImport', importMode: 'Copy', files }, LOOK_MS).catch((err: unknown) => {
      log(`Put each file in its own episode: the shows engine refused the import (${err instanceof Error ? err.message : String(err)})`);
      return null;
    });
    mine = null;
    // Re-read before writing (rule 3): only this download's own records change.
    if (!cmd) {
      takeBack(now);
      return { ok: false, why: 'refused' };
    }
    store.set(MANUAL_KEY, saved(store).map((r) => (r.hash === key && r.at === rec.at ? { ...r, commandId: cmd.id ?? null } : r)));
    store.set(PLACED_KEY, (store.get<PlacedRecord[]>(PLACED_KEY) ?? []).map((r) => (r.hash === key && r.at === now ? { ...r, commandId: cmd.id ?? null } : r)));
    log(`Put each file in its own episode: ${files.length} file(s) of a pack sent to the shows engine by their titles, copied (hardlinked), never moved`);
    return { ok: true, files: files.length };
  } catch (err) {
    // CineHarbor's own failure, not the engine's refusal: nothing stays saved, and the route answers 500 with it.
    if (mine != null) takeBack(mine);
    throw err;
  } finally {
    running.delete(key);
  }
}

/** Whether a command of the engine's has ended: true, false (queued or at work), or null - it could not be asked. */
async function commandOver(engine: Pick<ArrClient, 'get'>, id: number | null | undefined): Promise<boolean | null> {
  if (id == null) return null;
  const c = await engine.get<{ status?: string }>(`/command/${id}`, 20_000).catch(() => null);
  const st = (c?.status ?? '').toLowerCase();
  if (!st) return null;
  return !/^(queued|started)$/.test(st);
}

/**
 * Whether what was sent came in: each sent file is now the library's file of each of its episodes (the same size: a
 * link to it). All of them: `ok`. A file that is not there, once the import that carried it has ended: sent again by
 * itself (`RETRIES` times at most, `RETRY_PAUSE_MS` after the last send), when the plan, made again, still sends it
 * to the same episodes and sends nothing else. No try left: `partial`, with what did not come in; also when nothing
 * can be tried and nothing was seen `PLACE_WAIT_MS` after the last send (four times that while the engine says the
 * import is still at work). Until then null: still open. An engine that did not answer has told nothing (rule 6).
 *
 * The commands are asked BEFORE the library's files are read: an import that ends between the two reads would
 * otherwise read "ended" beside a file list from before its end, and a file that had just come in would be called out.
 *
 * A `partial` record is looked at again (the cleaner's rounds, the sheet, "Remove from the list"): every file in now
 * (a slow import, the owner's own hand) makes it `ok`.
 */
export async function checkPlaced(engine: Pick<ArrClient, 'get'> & Partial<Pick<ArrClient, 'post'>>, store: Store, hash: string, now = Date.now(), o: { plex?: PlexAsk; log?: (m: string) => void } = {}): Promise<PlacedRecord['checked'] | null> {
  const key = hash.toLowerCase();
  const log = o.log ?? (() => {});
  const read = () => (store.get<PlacedRecord[]>(PLACED_KEY) ?? []).find((r) => r.hash === key);
  const rec = read();
  if (!rec) return null;
  if (rec.checked === 'ok') return 'ok';
  type Sent = PlacedRecord['files'][number];
  const nameOf = (f: Sent) => f.name ?? f.path.split('/').pop() ?? f.path;
  const sentAt = (f: Sent) => (f.tries ? (f.triedAt ?? rec.at) : rec.at);
  // The commands first (see above). One question per command: the first import's, and each try's.
  const over = new Map<number, boolean | null>();
  if (!rec.checked) for (const id of new Set([rec.commandId, ...rec.files.filter((f) => f.tries).map((f) => f.tryCommand)])) if (id != null) over.set(id, await commandOver(engine, id));
  const [eps, efiles] = await Promise.all([engine.get<Episode[]>(`/episode?seriesId=${rec.seriesId}`, LOOK_MS).catch(() => null), engine.get<EpisodeFile[]>(`/episodefile?seriesId=${rec.seriesId}`, LOOK_MS).catch(() => null)]);
  if (!Array.isArray(eps) || !Array.isArray(efiles)) return rec.checked ?? null;
  const sizeOf = new Map(efiles.map((f) => [f.id, f.size]));
  const lacking = (f: Sent) => f.episodeIds.map((id) => eps.find((e) => e.id === id)).filter((e) => !e || !e.episodeFileId || sizeOf.get(e.episodeFileId) !== f.size);
  // A file the engine listed with no size cannot be told from the file it replaces: it is not judged either way (and
  // never makes a placement "short" by itself).
  const out = rec.files.filter((f) => !!f.size && lacking(f).length);
  // Re-read before writing (rule 3): only this record, and only if it is still the one read and in the state read.
  const change = (fn: (r: PlacedRecord) => PlacedRecord) => store.set(PLACED_KEY, (store.get<PlacedRecord[]>(PLACED_KEY) ?? []).map((r) => (r.hash === rec.hash && r.at === rec.at && r.checked === rec.checked ? fn(r) : r)));
  const finish = (checked: 'ok' | 'partial'): 'ok' | 'partial' => {
    const missing = out.flatMap((f) => lacking(f).map((e) => (e ? pe(e) : { season: 0, number: 0, title: '' }))).sort((x, y) => x.season - y.season || x.number - y.number);
    change((r) => {
      const { missing: _m, notPlaced: _n, goneSince: _g, ...rest } = r;
      return { ...rest, checked, placed: rec.files.length - out.length, ...(missing.length ? { missing } : {}), ...(out.length ? { notPlaced: out.map(nameOf) } : {}) };
    });
    // Decided: Home's "being added" for this send ends here, and the card says what came in.
    store.set(MANUAL_KEY, saved(store).filter((r) => !(r.hash === key && r.at === rec.at)));
    log(checked === 'ok' ? `Put each file in its own episode: all ${rec.files.length} file(s) sent are in their episodes${rec.checked === 'partial' ? ' (looked at again after it had ended short)' : ''}` : `Put each file in its own episode: ${rec.files.length - out.length} of ${rec.files.length} file(s) are in their episodes; not in: ${out.map(nameOf).join(', ')}`);
    return checked;
  };
  // Ended short before: only looked at again. (An empty episode list is no answer about the files: the show is gone
  // from the engine, which `placedRound` ends.)
  if (rec.checked === 'partial') return !out.length && eps.length ? finish('ok') : 'partial';
  if (!out.length) return finish('ok');
  const lastSend = lastSendOf(rec);
  const pastLimit = now - lastSend >= PLACE_WAIT_MS;
  // Each file that is not there: is the import that carried it over, and may it be sent again?
  const again: Sent[] = [];
  let waiting = false;
  let atWork = false;
  for (const f of out) {
    const id = f.tries ? f.tryCommand : rec.commandId;
    const said = id != null ? over.get(id) : null;
    if (said === false) atWork = true;
    // The first import with no command written down (a restart between the save and the engine's answer): the
    // engine may have got it and be at it, and nothing can be asked. Its files are never sent again from here (they
    // would be imported twice); they are waited for until the limit, then named, and the owner's next OK plans afresh.
    if (!f.tries && rec.commandId == null) {
      waiting = true;
      continue;
    }
    const ended = said ?? (now - sentAt(f) >= QUIET_MS ? true : null);
    if (!ended) waiting = true;
    else if (f.given || (f.tries ?? 0) >= RETRIES) continue;
    else if (now - sentAt(f) < RETRY_PAUSE_MS) waiting = true;
    else again.push(f);
  }
  // An import the engine says it is still at (a pack copied to another disk takes long) is not called short while it
  // runs, up to four times the limit, and nothing is sent beside it.
  if (atWork && now - lastSend < 4 * PLACE_WAIT_MS) return null;
  // The limit (rule 7) ends a wait, never a try that can still be made: after a restart the first look may come later
  // than the limit, and the tries left are used before the placement is called short.
  const wait = () => (pastLimit ? finish('partial') : null);
  if (!again.length) return waiting ? wait() : finish('partial');
  if (!engine.post || running.has(key)) return wait();
  running.add(key);
  try {
    const p = await plan(engine, key, o.plex);
    if (!p.ok) {
      // Not answered: nothing is known (rule 6). The download no longer in the queue: nothing can be sent again.
      if (p.why === 'unknown') return wait();
      log(`Put each file in its own episode: ${again.length} file(s) did not come in and cannot be sent again (${p.why})`);
      return finish('partial');
    }
    if (seasonPlaceOpen((k) => store.get(k), p.seriesId)) return wait();
    const set = (f: Sent, patch: Partial<Sent>) => change((r) => ({ ...r, files: r.files.map((x) => (x.path === f.path ? { ...x, ...patch } : x)) }));
    // "Nothing is lost" was judged over every file the fresh plan sends, together. So a try goes only when the plan
    // sends nothing but files of this try. Another file of this placement that still waits its turn: wait for it. A
    // file that is not this placement's, or has no try left: the plan is no longer the one the owner said yes to.
    const others = p.proposal.files.filter((x) => x.state === 'send' && !again.some((f) => f.path === x.path));
    if (others.length) {
      const pending = (x: PlaceFile) => out.some((f) => f.path === x.path && !f.given && (f.tries ?? 0) < RETRIES && !(!f.tries && rec.commandId == null));
      if (others.every(pending)) return wait();
      for (const f of again) set(f, { given: true });
      log(`Put each file in its own episode: ${again.map(nameOf).join(', ')} did not come in and ${again.length > 1 ? 'are' : 'is'} not sent again: the plan now also sends ${others.map((x) => x.name.split('/').pop()).join(', ')}, which the owner did not say yes to here`);
      return null;
    }
    // Several at once: each in its own import, in the same safe order as the first send.
    for (const f of sendOrder(again, p.unlinks)) {
      // Read again after the waits (rule 3): another check may have sent it meanwhile.
      const cur = read();
      const mine = cur && cur.at === rec.at && !cur.checked ? cur.files.find((x) => x.path === f.path) : undefined;
      if (!mine || (mine.tries ?? 0) !== (f.tries ?? 0) || mine.given) continue;
      const pf = p.proposal.files.find((x) => x.path === f.path);
      const sameTargets = !!pf && pf.to.length === f.episodeIds.length && pf.to.every((e) => f.episodeIds.includes(e.id));
      // In its place after all: the next check sees it. Anything else than "send, to the same episodes": never again
      // (what it would replace is not what the owner said yes to).
      if (pf?.state === 'inPlace' && sameTargets) continue;
      if (!pf || pf.state !== 'send' || !sameTargets) {
        set(f, { given: true });
        log(`Put each file in its own episode: ${nameOf(f)} did not come in and is not sent again (${pf ? `the plan now says "${pf.state}"${pf.why ? `: ${pf.why}` : ''}` : 'it is no longer among the download\'s files'})`);
        continue;
      }
      // The try is written down before it is sent (rule 1): a restart in between does not add a try.
      set(f, { tries: (f.tries ?? 0) + 1, triedAt: now, tryCommand: null });
      const cmd = await engine.post<{ id?: number }>('/command', { name: 'ManualImport', importMode: 'Copy', files: [importFile(p, pf)] }, LOOK_MS).catch((err: unknown) => {
        log(`Put each file in its own episode: the shows engine refused ${nameOf(f)} sent again (${err instanceof Error ? err.message : String(err)})`);
        return null;
      });
      if (cmd) {
        set(f, { tryCommand: cmd.id ?? null });
        log(`Put each file in its own episode: ${nameOf(f)} did not come in and was sent again by itself (try ${(f.tries ?? 0) + 1} of ${RETRIES}), copied (hardlinked)`);
      }
    }
    return null;
  } finally {
    running.delete(key);
  }
}

/**
 * The cleaner's round over the placements (its tv stage; also the first look after a restart). Records past their 30
 * days go. An open one is checked (a minute after its send). One that ended short is looked at again, and ends
 * (`closed: 'gone'`) once its download has not been in the engine's queue, or its show not in the engine, for
 * `GONE_MS`: nothing is left to put in place, and nothing to hold. `queue`: the engine's queue records as just read,
 * or null when it did not answer (then nothing is said about "gone", rule 6).
 */
export async function placedRound(engine: Pick<ArrClient, 'get'> & Partial<Pick<ArrClient, 'post'>>, store: Store, queue: { downloadId?: string }[] | null, now = Date.now(), o: { plex?: PlexAsk; log?: (m: string) => void } = {}): Promise<void> {
  const all = () => store.get<PlacedRecord[]>(PLACED_KEY) ?? [];
  if (all().some((r) => now - r.at >= KEEP_MS)) store.set(PLACED_KEY, all().filter((r) => now - r.at < KEEP_MS));
  const inQueue = queue ? new Set(queue.map((r) => r.downloadId?.toLowerCase()).filter(Boolean)) : null;
  for (const r of all()) {
    if (!r.checked) {
      if (now - r.at > 60_000) await checkPlaced(engine, store, r.hash, now, o).catch(() => null);
      continue;
    }
    if (r.checked !== 'partial' || !placedHolds(r, now)) continue;
    if ((await checkPlaced(engine, store, r.hash, now, o).catch(() => null)) !== 'partial') continue;
    // Still short. Is its download, and its show, still there? Not asked, or not answered: nothing is said.
    if (!inQueue) continue;
    let gone = !inQueue.has(r.hash);
    if (!gone) {
      const eps = await engine.get<Episode[]>(`/episode?seriesId=${r.seriesId}`, LOOK_MS).catch(() => null);
      if (!Array.isArray(eps)) continue;
      gone = !eps.length;
    }
    const patch = (fn: (x: PlacedRecord) => PlacedRecord) => store.set(PLACED_KEY, all().map((x) => (x.hash === r.hash && x.at === r.at && x.checked === 'partial' && !x.closed ? fn(x) : x)));
    if (!gone) {
      if (r.goneSince != null) patch(({ goneSince: _g, ...x }) => x);
    } else if (r.goneSince == null) patch((x) => ({ ...x, goneSince: now }));
    else if (now - r.goneSince >= GONE_MS) {
      patch((x) => ({ ...x, closed: 'gone' as const }));
      (o.log ?? (() => {}))(`Put each file in its own episode: the placement that ended short (${(r.notPlaced ?? []).join(', ') || 'some files'}) is closed: its download is no longer in the shows engine's queue`);
    }
  }
}

/**
 * What a placement says about letting its download go (the cleaner's `blockedButImported`, and its passes that remove
 * a finished download): true - every file of the pack was put in place and seen there; false - a placement is open,
 * or ended short and still holds (`placedHolds`): the download is not let go and not removed, whatever its messages
 * say (an episode may be in no library file); undefined - no placement, one that left files out, or one that holds no
 * more (closed, 30 days old, or a short one of an earlier version): the messages decide.
 */
export const placedSays = (store: Store | undefined, clock: () => number = Date.now) => (hash: string): boolean | undefined => {
  const p = placedOf(store, hash);
  if (!p) return undefined;
  if (p.checked === 'ok') return p.complete ? true : undefined;
  return placedHolds(p, clock()) ? false : undefined;
};

/** A placement of this download is open (sent, not decided): Home says "being added", and a second OK is `already`. */
export const placedOpen = (store: Store | undefined, hash: string | null | undefined, now = Date.now()): boolean => {
  const p = placedOf(store, hash);
  return !!p && isOpen(p, now);
};

/**
 * For a show's page: the placements of its downloads that ended short, still hold and say which files, per season of
 * the files that did not come in: how many of the files sent are in, and those names.
 */
export function placedPartly(store: Store, seriesId: number, now = Date.now()): { season: number; placed: number; of: number; names: string[] }[] {
  const out: { season: number; placed: number; of: number; names: string[] }[] = [];
  for (const r of store.get<PlacedRecord[]>(PLACED_KEY) ?? []) {
    if (r.seriesId !== seriesId || r.checked !== 'partial' || !placedHolds(r, now) || !r.notPlaced?.length || r.placed == null) continue;
    const seasons = [...new Set((r.missing ?? []).map((m) => m.season).filter((n) => n >= 1))];
    for (const season of seasons) if (!out.some((x) => x.season === season)) out.push({ season, placed: r.placed, of: r.files.length, names: r.notPlaced });
  }
  return out;
}

/** The record of a placement for this download, if any. */
export const placedOf = (store: Store | undefined, hash: string | null | undefined): PlacedRecord | null =>
  (store && hash ? (store.get<PlacedRecord[]>(PLACED_KEY) ?? []).find((r) => r.hash === hash.toLowerCase()) : null) ?? null;

/**
 * After the send: asked every 20 seconds whether it came in, until it is decided (rule 7: `checkPlaced` decides within
 * `PLACE_WAIT_MS` of the last send, and sends a file again `RETRIES` times at most; the cleaner asks again later for
 * one a restart cut short). A background promise: its caller adds the `.catch`.
 */
export async function followPlaced(engine: Pick<ArrClient, 'get' | 'post'>, store: Store, hash: string, wait = (ms: number) => new Promise((r) => setTimeout(r, ms).unref()), o: { plex?: PlexAsk; log?: (m: string) => void } = {}): Promise<void> {
  // (The default wait is unref'd: a wait for this check never keeps Core from stopping.)
  const until = Date.now() + (RETRIES + 4) * PLACE_WAIT_MS + 60_000;
  while (Date.now() < until) {
    await wait(20_000);
    if (await checkPlaced(engine, store, hash, Date.now(), o)) return;
  }
}

/**
 * State now's line: the placements of the last 30 days, and, marked `!!`, one still not checked an hour after it was
 * sent (the cleaner checks unchecked ones every half hour; one left unchecked is a check that never ends).
 */
export function placedStateLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const recs = get<PlacedRecord[]>(PLACED_KEY) ?? [];
  const n = (c: PlacedRecord['checked']) => recs.filter((r) => r.checked === c).length;
  const last = recs.map((r) => r.at).sort((a, b) => b - a)[0];
  const stuck = recs.filter((r) => !r.checked && now - r.at > 3_600_000).length;
  return {
    machine: 'Files put in their own episodes',
    state: recs.length ? `30 d: ${recs.length} pack(s) · ${n('ok')} came in · ${n('partial')} not all · ${recs.length - n('ok') - n('partial')} being checked` : 'none in 30 d',
    ...(last ? { since: new Date(last).toISOString() } : {}),
    broken: stuck ? [`${stuck} placement(s) sent more than an hour ago and never checked`] : [],
  };
}
