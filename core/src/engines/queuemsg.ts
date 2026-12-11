/**
 * Sonarr/Radarr queue messages: one per file, often the same one dozens of times with a different
 * time ("Episode file already imported at 11/08/2026 08:14:28"). Shown once each, with a count.
 */
const ALREADY = /already imported/i;
/** Files Sonarr cannot place (specials named like a season, extras): no reason to keep a finished pack. */
const BENIGN = /contains all episodes in seasons|Unable to parse file|Unable to determine if file is a sample|Sample|No files found are eligible|Invalid season or episode|Unknown Series|not a video file/i;

const strip = (m: string) => m.replace(/\s+at\s+\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}[ T]\d{1,2}:\d{2}(:\d{2})?\s*(AM|PM)?/gi, '').replace(/\s+/g, ' ').trim();

export function summarizeMessages(msgs: string[]): string | null {
  const counts = new Map<string, number>();
  for (const m of msgs.map(strip).filter(Boolean)) counts.set(m, (counts.get(m) ?? 0) + 1);
  if (!counts.size) return null;
  return [...counts].map(([m, n]) => (n > 1 ? `${m} (×${n})` : m)).join(' · ');
}

/** Every file is either already in the library or one Sonarr cannot place (and at least one was imported). */
export function alreadyInLibrary(msgs: string[]): boolean {
  return msgs.some((m) => ALREADY.test(m)) && msgs.every((m) => ALREADY.test(m) || BENIGN.test(m));
}

export type QueueMsgRec = { id: number; title?: string; downloadId?: string; indexer?: string; seriesId?: number; episodeId?: number; trackedDownloadState?: string; statusMessages?: { title?: string; messages?: string[] }[] };

const msgsOf = (r: QueueMsgRec) => (r.statusMessages ?? []).flatMap((m) => m.messages ?? []);

/**
 * "Episode file on disk contains more episodes than this file contains": the library keeps this episode in one joined
 * file with the next (a two-part story), the pack has the parts apart. The episode is in the library - but only when the
 * file really is the episode its number says (`lookAtFiles`).
 */
const JOINED = /contains more episodes than this file contains/i;

/** An episode as the shows engine lists it, for its title. */
export type EpisodeTitle = { seasonNumber: number; episodeNumber: number; title?: string | null };
export type PackEpisode = { season: number; number: number; title: string };

/** Words of a title or a name for a match: lower case, "(1)" and "Part 1" taken out, every sign a space. */
const wordsOf = (s: string) => ` ${s.toLowerCase().replace(/\(\d+\)/g, ' ').replace(/\bparts?[ ._-]*\d+([ ._-]+(and|&)[ ._-]*\d+)?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim()} `;
/** "S07E10" in a file's name: its season, its first episode, and what the name says after it. */
function numberOf(name: string): { season: number; number: number; rest: string } | null {
  const m = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})((?:[ ._&-]*e\d{1,3})*)/i.exec(name);
  return m ? { season: Number(m[1]), number: Number(m[2]), rest: name.slice(m.index + m[0].length) } : null;
}
/** The title's own words are in the name (a title of fewer than three letters tells nothing). */
function nameHas(rest: string, title: string | null | undefined): boolean {
  const core = wordsOf(title ?? '').trim();
  return core.replace(/ /g, '').length >= 3 && wordsOf(rest).includes(` ${core} `);
}

/**
 * The files of one download, each with every message the engine gave it (each record of a pack repeats them), judged:
 * - `covered`: every file is in the library - "already imported", one the engine cannot place, or refused for the
 *   library's joined file while its name carries its own episode's title; and at least one was imported or joined;
 * - `joined`: how many files are covered by a joined file of the library;
 * - `misnumbered`: episodes a refused file really is, by the title in its name, when that is another episode's than its
 *   number's (a pack that counts a two-part episode as one numbers every later file one lower).
 * Without the titles (`episodes` null) a joined file is never covered: what could not be checked is not believed.
 */
export function lookAtFiles(records: QueueMsgRec[], episodes: EpisodeTitle[] | null | undefined): { covered: boolean; joined: number; misnumbered: PackEpisode[] } {
  const files = new Map<string, string[]>();
  for (const r of records) for (const m of r.statusMessages ?? []) files.set(m.title ?? '', [...(files.get(m.title ?? '') ?? []), ...(m.messages ?? [])]);
  const titleOf = (season: number, number: number) => episodes?.find((e) => e.seasonNumber === season && e.episodeNumber === number)?.title;
  let covered = true;
  let some = false;
  let joined = 0;
  const misnumbered: PackEpisode[] = [];
  for (const [name, msgs] of files) {
    const n = numberOf(name);
    if (msgs.every((m) => ALREADY.test(m) || BENIGN.test(m))) {
      if (msgs.some((m) => ALREADY.test(m))) some = true;
      continue;
    }
    const own = !!n && nameHas(n.rest, titleOf(n.season, n.number));
    if (own && msgs.some((m) => JOINED.test(m)) && msgs.every((m) => ALREADY.test(m) || BENIGN.test(m) || JOINED.test(m))) {
      joined++;
      some = true;
      continue;
    }
    covered = false;
    // Refused, and its name carries the title of another episode of its season: that episode is what it is.
    if (n && !own) {
      const other = (episodes ?? []).find((e) => e.seasonNumber === n.season && e.episodeNumber !== n.number && nameHas(n.rest, e.title));
      if (other && !misnumbered.some((x) => x.season === other.seasonNumber && x.number === other.episodeNumber)) misnumbered.push({ season: other.seasonNumber, number: other.episodeNumber, title: other.title ?? '' });
    }
  }
  return { covered: covered && some, joined, misnumbered };
}

/**
 * Finished downloads Sonarr keeps "blocked" forever although every episode in them is already in the
 * library (a pack with specials it cannot place, or with the parts of an episode the library keeps joined). Grouped by
 * download. `titles`: the show's episodes (their titles), for the joined files; none: those are not believed. `placed`
 * (placebytitle.ts `placedSays`): true - a misnumbered pack whose every file was put in its own episode and seen there
 * (`checkPlaced`); false - a placement of this download is open or ended short, and it is never let go, whatever its
 * messages say (Dec 9: the engine filled an emptied episode by the pack's numbers, every file then read "already
 * imported", and one episode was in no library file); undefined - no placement: the messages decide.
 */
export function blockedButImported(records: QueueMsgRec[], titles?: (seriesId: number | undefined) => EpisodeTitle[] | null | undefined, placed?: (downloadId: string) => boolean | undefined): { downloadId: string; seriesId?: number; recs: QueueMsgRec[] }[] {
  const by = new Map<string, QueueMsgRec[]>();
  for (const r of records) if (r.downloadId) by.set(r.downloadId.toLowerCase(), [...(by.get(r.downloadId.toLowerCase()) ?? []), r]);
  return [...by]
    .filter(([id, recs]) => {
      if (!recs.every((r) => /^import(Blocked|Pending)$/.test(r.trackedDownloadState ?? ''))) return false;
      const says = placed?.(id);
      if (says === false) return false;
      return alreadyInLibrary(recs.flatMap(msgsOf)) || lookAtFiles(recs, titles?.(recs[0].seriesId)).covered || says === true;
    })
    .map(([downloadId, recs]) => ({ downloadId, seriesId: recs[0].seriesId, recs }));
}

/** A record whose files include one refused for the library's joined file (its show's titles are needed to judge it). */
export const hasJoined = (r: QueueMsgRec) => msgsOf(r).some((m) => JOINED.test(m));
