/**
 * Takes an English text subtitle track out of a video and writes it as an SRT file next to it, for the formats the
 * subtitle engine has no reader for. It runs inside the subtitle engine's own container (which has ffprobe and
 * ffmpeg and sees the video at the path the engine itself gives for it); `exec` runs one command there.
 *
 * The commands are the ones measured with ffmpeg 6.1 on a made-up MP4 with two `mov_text` English tracks (one
 * forced): the look lists each subtitle stream's index, format, language and forced mark as JSON; the extraction
 * writes one stream as SRT. It writes only its own part file and then gives it the final name, never over a file
 * of that name; the only files it removes are its own part file and its own too-small result.
 */
import { MIN_SUB_BYTES } from './gemini.ts';

/**
 * Text formats ffmpeg turns into an SRT file as they are, and why each is here. Anything else (an image track, a
 * format with its own drawing) is left to the engine's own failure.
 */
export const TEXT_CODECS: Record<string, string> = {
  mov_text: 'the MP4 file\'s own text subtitles: the subtitle engine cannot read them, ffmpeg writes them as SRT',
  tx3g: 'the same MP4 text subtitles under their older name',
};

export const LOOK_LIMIT_MS = 30_000;
export const EXTRACT_LIMIT_MS = 5 * 60_000;
/**
 * The tool itself is ended inside the container (`timeout -s KILL`), a little before Core stops waiting: killing
 * `docker exec` alone leaves ffmpeg reading the film from the disk (often the one being watched) after Core gave up.
 */
const INSIDE_LIMIT_S = { look: (LOOK_LIMIT_MS - 5_000) / 1000, extract: (EXTRACT_LIMIT_MS - 10_000) / 1000 };
const limited = (seconds: number, args: string[]) => ['timeout', '-s', 'KILL', String(seconds), ...args];
/** Reading, removing and naming a file: quick, but each has a limit too. */
const STEP_LIMIT_MS = 30_000;

/** Runs a command inside the subtitle engine's container; rejects on a failure or when the limit passes. */
export type Exec = (args: string[], limitMs: number) => Promise<string>;

type Stream = { index?: number; codec_name?: string; tags?: { language?: string }; disposition?: { forced?: number } };

/** The English text tracks that are not forced (signs only), in the file's order. */
export function englishTextTracks(probeJson: string): { index: number; codec: string }[] {
  const streams = (JSON.parse(probeJson) as { streams?: Stream[] }).streams ?? [];
  return streams
    .filter((s) => typeof s.index === 'number' && !!s.codec_name && TEXT_CODECS[s.codec_name] && /^(en|eng|english)$/i.test(s.tags?.language ?? '') && !s.disposition?.forced)
    .map((s) => ({ index: s.index!, codec: s.codec_name! }));
}

/**
 * Subtitle formats that are pictures, not text (a Blu-ray's PGS, a DVD's VobSub, DVB): nothing can be translated from
 * them. Their names as ffprobe gives them.
 */
export const IMAGE_CODECS = new Set(['hdmv_pgs_subtitle', 'pgssub', 'dvd_subtitle', 'dvdsub', 'dvb_subtitle', 'dvbsub', 'xsub']);

/** What the English tracks inside a video are, forced ones (signs only) left out: pictures, text, or a format not known here. */
export interface EnglishTrackKinds {
  image: number;
  text: number;
  other: number;
  /** Each format's name once, in the file's order (at most 8, each at most 32 characters). */
  codecs: string[];
}

/** Every English track that is not forced, by kind. Throws when the answer is not ffprobe's list. */
export function englishTrackKinds(probeJson: string): EnglishTrackKinds {
  const streams = (JSON.parse(probeJson) as { streams?: Stream[] }).streams ?? [];
  const en = streams.filter((s) => !!s.codec_name && /^(en|eng|english)$/i.test(s.tags?.language ?? '') && !s.disposition?.forced);
  const codecs = [...new Set(en.map((s) => s.codec_name!.toLowerCase().slice(0, 32)))].slice(0, 8);
  const image = en.filter((s) => IMAGE_CODECS.has(s.codec_name!.toLowerCase())).length;
  const text = en.filter((s) => TEXT_ANY.has(s.codec_name!.toLowerCase())).length;
  return { image, text, other: en.length - image - text, codecs };
}
/** Text formats, whoever reads them (the engine itself, or ffmpeg for `TEXT_CODECS`). */
const TEXT_ANY = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'text', 'mov_text', 'tx3g', 'microdvd', 'subviewer', 'subviewer1', 'sami', 'realtext', 'jacosub', 'mpl2', 'pjs', 'stl', 'vplayer', 'eia_608', 'ttml']);

/** The look at a video's subtitle tracks (ffprobe inside the container: 30 s, killed a little before inside). */
const lookArgs = (video: string) => limited(INSIDE_LIMIT_S.look, ['ffprobe', '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags=language:stream_disposition=forced', '-of', 'json', video]);

/**
 * The English tracks inside a video, by kind, before anything is sent to the engine: a film whose every English track
 * is a picture is known as one, and no request is spent on each of them (the case of 29 November 2026: 21 PGS tracks).
 * Null when the look failed or its answer was not the list: then nothing is known, and the engine's own answer tells.
 */
export async function lookEnglishTracks(exec: Exec, video: string): Promise<EnglishTrackKinds | null> {
  try {
    return englishTrackKinds(await exec(lookArgs(video), LOOK_LIMIT_MS));
  } catch {
    return null;
  }
}

/** How many cues of an SRT text parse (a number, a time line, text); and of how many blocks. */
export function srtCues(text: string): { cues: number; blocks: number } {
  const blocks = text.replace(/\r/g, '').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const time = /^\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/;
  const cues = blocks.filter((b) => {
    const [n, t, ...rest] = b.split('\n');
    return /^\d+$/.test(n?.trim() ?? '') && time.test(t?.trim() ?? '') && rest.join('').trim().length > 0;
  }).length;
  return { cues, blocks: blocks.length };
}

/** Looks like a subtitle: big enough, and most of its blocks are cues that parse. */
export const looksLikeSubtitle = (text: string) => {
  const { cues, blocks } = srtCues(text);
  return Buffer.byteLength(text) >= MIN_SUB_BYTES && cues > 0 && cues * 2 >= blocks;
};

/** `<the video's name without its ending>.en.srt`, in the video's own folder. */
export const englishFileFor = (video: string) => `${video.replace(/\.[^./]*$/, '')}.en.srt`;

/**
 * docker's own first words when the container did not run a command: the daemon refused it (a container that is
 * restarting, not running, or not there), or the daemon could not be reached.
 */
const DOCKER_DID_NOT_RUN = /^(Error response from daemon:|Error: No such container:|Cannot connect to the Docker daemon|error during connect:)/;

/**
 * A failed step in Core's own words: the step, its exit code (137: ended at its limit inside the container), or that it
 * passed its limit. Nothing a tool printed is passed on: it names the film's folder and file, in its own quoting (a name
 * with an apostrophe comes out as 'Film'\''s …'). The log, the record and the report get the step, its exit code and
 * Core's own words.
 */
export function stepWords(step: string, err: unknown): string {
  const e = String(err);
  if (/timed out/.test(e)) return `${step}: passed its limit`;
  const code = /failed \((\d+)\)/.exec(e)?.[1];
  if (code === '137') return `${step}: exit code 137 (ended at its limit inside the container)`;
  return code ? `${step}: exit code ${code}` : `${step}: the container did not run it`;
}

/**
 * The container did not run the step: docker's exec failed with no exit code at all (docker missing, a CLI killed), or
 * docker itself said so, whatever the code (docker() reports every failed exec with one: `failed (1): Error response
 * from daemon: Container … is restarting`). Not a fact about the film (the routes try again): said by a mark, so
 * nobody has to match these words. Only docker's own words count, at the start of what it wrote after the code, so
 * neither a tool's words nor a film's name (both can follow, or come before, in the same text) mark it.
 */
export function containerDidNotRun(err: unknown): { notRun?: true } {
  const e = String(err);
  if (/timed out/.test(e)) return {};
  const after = /failed \(\d+\): ([\s\S]*)$/.exec(e);
  if (!after) return /failed \(\d+\)/.test(e) ? {} : { notRun: true };
  return DOCKER_DID_NOT_RUN.test(after[1]) ? { notRun: true } : {};
}

export type ExtractResult =
  | { ok: true; file: string; track: number; codec: string; bytes: number; seconds: number }
  | { ok: false; why: 'file_there' | 'no_track' | 'look_failed' | 'extract_failed' | 'too_small'; detail?: string; notRun?: true };

/**
 * Takes the first English text track that is not forced out of `video` into `<name>.en.srt`. Never over a file of
 * that name (looked at first, and again by the rename itself). A result that does not look like a subtitle is
 * removed and the next English track is tried. Whatever fails, its own part file is removed (best effort).
 */
export async function extractEnglish(exec: Exec, video: string, log: (line: string) => void = () => {}): Promise<ExtractResult> {
  const target = englishFileFor(video);
  const part = `${target}.cineharbor-part`;
  const plain = stepWords;
  const notRun = containerDidNotRun;
  const removePart = () => exec(['rm', '-f', part], STEP_LIMIT_MS).then(
    () => undefined,
    () => undefined,
  );
  let probe: string;
  try {
    probe = await exec(lookArgs(video), LOOK_LIMIT_MS);
  } catch (err) {
    return { ok: false, why: 'look_failed', detail: plain('the look (ffprobe)', err), ...notRun(err) };
  }
  let tracks: { index: number; codec: string }[];
  try {
    tracks = englishTextTracks(probe);
  } catch {
    return { ok: false, why: 'look_failed', detail: 'the look (ffprobe): its answer was not the list of tracks' };
  }
  if (!tracks.length) return { ok: false, why: 'no_track' };
  // A file of that name is somebody's (a download, an earlier extraction): never written over.
  try {
    if ((await exec(['sh', '-c', '[ -e "$1" ] && echo there || echo none', 'sh', target], STEP_LIMIT_MS)).trim() !== 'none') return { ok: false, why: 'file_there' };
  } catch (err) {
    return { ok: false, why: 'look_failed', detail: plain('the look for a file of that name', err), ...notRun(err) };
  }
  let small = false;
  for (const t of tracks) {
    const began = Date.now();
    let step = `the extraction of track 0:${t.index} (ffmpeg)`;
    try {
      await exec(limited(INSIDE_LIMIT_S.extract, ['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', video, '-map', `0:${t.index}`, '-c:s', 'srt', '-f', 'srt', part]), EXTRACT_LIMIT_MS);
      step = 'reading the result back';
      const text = await exec(['cat', part], STEP_LIMIT_MS);
      if (!looksLikeSubtitle(text)) {
        // A track of signs or a stray line: its own result goes, and the next English track is tried.
        log(`Subtitles: the English track 0:${t.index} (${t.codec}) taken out of the video has ${Buffer.byteLength(text)} bytes, ${srtCues(text).cues} cue(s): not used`);
        small = true;
        await removePart();
        continue;
      }
      // The final name, never over a file of that name (one may have come meanwhile): exit 3 when it is there.
      step = 'giving the file its name';
      await exec(['sh', '-c', '[ -e "$2" ] && exit 3; mv -n "$1" "$2"; [ -e "$1" ] && exit 3; exit 0', 'sh', part, target], STEP_LIMIT_MS);
      const seconds = Math.round((Date.now() - began) / 100) / 10;
      const bytes = Buffer.byteLength(text);
      log(`Subtitles: took the English track 0:${t.index} (${t.codec}) out of the video: ${bytes} bytes in ${seconds} s`);
      return { ok: true, file: target, track: t.index, codec: t.codec, bytes, seconds };
    } catch (err) {
      await removePart();
      const there = /exit 3|\(3\)/.test(String(err));
      log(`Subtitles: taking the English track 0:${t.index} (${t.codec}) out of the video failed after ${Math.round((Date.now() - began) / 1000)} s: ${plain(step, err)}`);
      return there ? { ok: false, why: 'file_there' } : { ok: false, why: 'extract_failed', detail: plain(step, err), ...notRun(err) };
    }
  }
  return small ? { ok: false, why: 'too_small' } : { ok: false, why: 'no_track' };
}
