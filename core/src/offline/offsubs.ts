/**
 * Subtitles inside the video, for an offline copy (the owner's test of 2 December 2026: a 4K WEB-DL MKV with 43
 * subtitle tracks inside it and no .srt beside it reached the phone with no subtitles at all; Plex's conversion drops
 * the tracks, and the copy took only the files beside the library file). When a copy has no Hebrew (or no English)
 * file beside it, the text track of that language is taken out of the library file into an .srt beside the copy.
 *
 * How, and why this way: the same tools as the English track taken out for a translation (engines/subextract.ts,
 * docs 9.14) and the picture reading (9.27): ffprobe and ffmpeg inside the subtitle engine's container, which sees the
 * library at the engines' paths (`/data/…`, `/disks/<slug>/…`). ffmpeg writes into a work folder of CineHarbor's own
 * inside the engine's config folder (on the Mac's own disk, as the picture reading's is), never into the film's
 * folder; Core reads the result there on the Mac (whole files, so a Hebrew letter is never cut between two pieces of
 * docker's output) and writes it on the fast disk itself, known by its volume id (offline.ts). One pass of ffmpeg takes
 * every language needed at once: the film is read once.
 *
 * Which track: a text track only (subrip, ass, mov_text, webvtt…; never a picture track, PGS or VobSub, which no player
 * of an .srt can show). Of a language, a normal track first, then one for the hard of hearing (SDH), then a forced one
 * (signs only) as the last choice; in the file's order within each. A result that does not look like a subtitle (under
 * 2 KB, or cues that do not parse) is not used, and the next track of that language is tried (three at most).
 */
import { IMAGE_CODECS, containerDidNotRun, looksLikeSubtitle, stepWords } from '../engines/subextract.ts';
import { markText, type MarksWant } from '../engines/rtl.ts';

/** The work folder's name, inside the subtitle engine's config folder (`/config/<this>` in its container). */
export const INSIDE_WORK = 'cineharbor-offline';

/**
 * The text as the phone gets it: Hebrew with the owner's direction marks (the rule every Hebrew file of the library
 * follows, engines/rtl.ts: each Hebrew line wrapped in U+202B … U+202C, or no mark at all), so a line that ends in a
 * full stop or begins with a number shows right to left as the library's own files do. English as it came.
 */
export const phoneText = (lang: SubLang, text: string, want: MarksWant) => (lang === 'he' ? markText(text, want) : text);

export type SubLang = 'he' | 'en';
export type TrackKind = 'normal' | 'sdh' | 'forced';
export interface InsideTrack {
  index: number;
  codec: string;
  kind: TrackKind;
}

/** Text formats ffmpeg writes as SRT. Anything else (pictures, a format not known here) is never taken. */
export const INSIDE_TEXT = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'tx3g', 'webvtt', 'text']);
const LANG: Record<SubLang, RegExp> = { he: /^(he|heb|hebrew|iw)([-_].*)?$/i, en: /^(en|eng|english)([-_].*)?$/i };
/** At most this many tracks of one language are tried. */
export const INSIDE_TRIES_PER_LANG = 3;

export const INSIDE_LOOK_LIMIT_MS = 30_000;
/**
 * One pass of ffmpeg reads the whole film (a 4K film of 20-60 GB from a USB disk): 20 minutes at most. Ended inside the
 * container a little before (`timeout -s KILL`), so nothing goes on reading the film after Core gave up.
 */
export const INSIDE_EXTRACT_LIMIT_MS = 20 * 60_000;
const INSIDE_S = { look: (INSIDE_LOOK_LIMIT_MS - 5_000) / 1000, extract: (INSIDE_EXTRACT_LIMIT_MS - 15_000) / 1000 };
const limited = (seconds: number, args: string[]) => ['timeout', '-s', 'KILL', String(seconds), ...args];

type Stream = { index?: number; codec_name?: string; tags?: { language?: string; title?: string }; disposition?: { forced?: number; hearing_impaired?: number } };

const kindOf = (s: Stream): TrackKind => {
  const title = s.tags?.title ?? '';
  if (s.disposition?.forced || /forced/i.test(title)) return 'forced';
  if (s.disposition?.hearing_impaired || /\b(sdh|hi|cc)\b|hearing/i.test(title)) return 'sdh';
  return 'normal';
};
const ORDER: Record<TrackKind, number> = { normal: 0, sdh: 1, forced: 2 };

/**
 * The text tracks of a language in ffprobe's answer, best first (normal, SDH, forced; the file's order within each),
 * and how many picture tracks of that language there are. Throws when the answer is not ffprobe's list.
 */
export function insideTracks(probeJson: string, lang: SubLang): { text: InsideTrack[]; pictures: number } {
  const streams = (JSON.parse(probeJson) as { streams?: Stream[] }).streams;
  if (!Array.isArray(streams)) throw new Error('not the list of tracks');
  const mine = streams.filter((s) => typeof s.index === 'number' && !!s.codec_name && LANG[lang].test((s.tags?.language ?? '').trim()));
  const text = mine
    .filter((s) => INSIDE_TEXT.has(s.codec_name!.toLowerCase()))
    .map((s) => ({ index: s.index!, codec: s.codec_name!.toLowerCase(), kind: kindOf(s) }))
    .sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.index - b.index);
  return { text, pictures: mine.filter((s) => IMAGE_CODECS.has(s.codec_name!.toLowerCase())).length };
}

/** The look at a video's subtitle tracks: index, format, language, title, forced and SDH marks. */
export const insideLookArgs = (video: string) =>
  limited(INSIDE_S.look, ['ffprobe', '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags=language,title:stream_disposition=forced,hearing_impaired', '-of', 'json', video]);

/** One pass of ffmpeg: each chosen track written as SRT into its own file of the work folder. */
export const insideExtractArgs = (video: string, outs: { index: number; file: string }[]) =>
  limited(INSIDE_S.extract, ['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', video, ...outs.flatMap((o) => ['-map', `0:${o.index}`, '-c:s', 'srt', '-f', 'srt', o.file])]);

/**
 * The place of a Mac path inside the engines: the main library folder is `/data`, another library disk's is
 * `/disks/<slug>`. Null for a path under none of them (nothing is run for it).
 */
export function enginePathOf(file: string, libraryRoot: string | null | undefined, disks: { slug: string; root: string }[]): string | null {
  const under = (root: string) => file === root || file.startsWith(root.endsWith('/') ? root : `${root}/`);
  const all = [...(libraryRoot ? [{ root: libraryRoot.replace(/\/+$/, ''), at: '/data' }] : []), ...disks.map((d) => ({ root: d.root.replace(/\/+$/, ''), at: `/disks/${d.slug}` }))]
    .filter((x) => x.root && under(x.root))
    .sort((a, b) => b.root.length - a.root.length);
  const best = all[0];
  return best ? `${best.at}${file.slice(best.root.length)}` : null;
}

export type InsideOne =
  | { ok: true; text: string; track: number; codec: string; kind: TrackKind }
  | { ok: false; why: 'no_track' | 'pictures_only' | 'too_small' | 'look_failed' | 'extract_failed'; detail?: string; again?: true };

export interface InsideParts {
  /** Runs a command inside the subtitle engine's container; rejects on a failure or when the limit passes. */
  exec: (args: string[], limitMs: number) => Promise<string>;
  /** The work folder: where the container writes (`inside`), and the same folder on the Mac (`mac`). */
  work: { inside: string; mac: string };
  /** Reads a file of the work folder on the Mac (UTF-8); throws when it is not there. */
  read: (file: string) => Promise<string>;
  /** Removes a file of the work folder on the Mac (best effort). */
  remove: (file: string) => Promise<void>;
}

/** One line for the report and the log: what each language came to, never a title or a path. */
export function insideWords(got: Partial<Record<SubLang, InsideOne>>): string {
  return (Object.entries(got) as [SubLang, InsideOne][])
    .map(([l, g]) => (g.ok ? `${l} taken (track 0:${g.track}, ${g.codec}${g.kind === 'normal' ? '' : `, ${g.kind}`})` : `${l} ${g.why.replace(/_/g, ' ')}${g.detail ? ` (${g.detail})` : ''}`))
    .join('; ');
}

/**
 * Takes the text track of each language in `langs` out of `video` (its path inside the engines). `tag` names the work
 * files (a copy's id). Whatever happens, the work files are removed. `again`: the step tells nothing of the film (the
 * container did not run it, it passed its limit, the look failed), worth another try later.
 */
export async function takeInside(p: InsideParts, video: string, langs: SubLang[], tag: string, log: (m: string) => void = () => {}): Promise<Partial<Record<SubLang, InsideOne>>> {
  const out: Partial<Record<SubLang, InsideOne>> = {};
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tag)) throw new Error('not a work name');
  let probe: string;
  try {
    probe = await p.exec(insideLookArgs(video), INSIDE_LOOK_LIMIT_MS);
  } catch (err) {
    for (const l of langs) out[l] = { ok: false, why: 'look_failed', detail: stepWords('the look (ffprobe)', err), again: true };
    return out;
  }
  const lists: Partial<Record<SubLang, InsideTrack[]>> = {};
  for (const l of langs) {
    let found: { text: InsideTrack[]; pictures: number };
    try {
      found = insideTracks(probe, l);
    } catch {
      out[l] = { ok: false, why: 'look_failed', detail: 'the look (ffprobe): its answer was not the list of tracks', again: true };
      continue;
    }
    if (!found.text.length) out[l] = { ok: false, why: found.pictures ? 'pictures_only' : 'no_track' };
    else lists[l] = found.text.slice(0, INSIDE_TRIES_PER_LANG);
  }
  for (let round = 0; round < INSIDE_TRIES_PER_LANG; round++) {
    const now = (Object.keys(lists) as SubLang[]).filter((l) => !out[l] && lists[l]![round]);
    if (!now.length) break;
    const files = now.map((l) => ({ lang: l, track: lists[l]![round], name: `${tag}.${l}.srt` }));
    const began = Date.now();
    try {
      await p.exec(insideExtractArgs(video, files.map((f) => ({ index: f.track.index, file: `${p.work.inside}/${f.name}` }))), INSIDE_EXTRACT_LIMIT_MS);
    } catch (err) {
      const words = stepWords(`taking the track${files.length > 1 ? 's' : ''} ${files.map((f) => `0:${f.track.index}`).join(', ')} out of the film (ffmpeg)`, err);
      const again = /timed out/.test(String(err)) || /exit code 137/.test(words) || !!containerDidNotRun(err).notRun;
      for (const f of files) out[f.lang] = { ok: false, why: 'extract_failed', detail: words, ...(again ? { again: true as const } : {}) };
      for (const f of files) await p.remove(`${p.work.mac}/${f.name}`).catch(() => {});
      log(`Offline copies: ${words} after ${Math.round((Date.now() - began) / 1000)} s`);
      break;
    }
    const seconds = Math.round((Date.now() - began) / 1000);
    for (const f of files) {
      const text = await p.read(`${p.work.mac}/${f.name}`).catch(() => '');
      await p.remove(`${p.work.mac}/${f.name}`).catch(() => {});
      if (looksLikeSubtitle(text)) {
        out[f.lang] = { ok: true, text, track: f.track.index, codec: f.track.codec, kind: f.track.kind };
        log(`Offline copies: took the ${f.lang} track 0:${f.track.index} (${f.track.codec}, ${f.track.kind}) out of the film: ${Buffer.byteLength(text)} bytes, the pass took ${seconds} s`);
      } else {
        log(`Offline copies: the ${f.lang} track 0:${f.track.index} (${f.track.codec}, ${f.track.kind}) taken out of the film has ${Buffer.byteLength(text)} bytes: not used`);
        if (!lists[f.lang]![round + 1]) out[f.lang] = { ok: false, why: 'too_small' };
      }
    }
  }
  return out;
}
