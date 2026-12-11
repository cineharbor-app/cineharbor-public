/**
 * Which film a Google Cast device is given (docs/STATE-MACHINES.md "Google Cast video"): the file as it is when Google
 * promises the device plays it, else Plex's HLS with the picture copied when it can be ("direct stream").
 *
 * What Google promises ("Supported Media for Google Cast", developers.google.com/cast/docs/media): MP4 (and HLS, DASH,
 * WebM) containers; H.264 on every Cast device; HEVC on Chromecast Ultra, Chromecast with Google TV and Google TV
 * Streamer (and TVs with Google TV inside, which are not named by a model Core can tell); AAC and MP3 sound (AC-3 and
 * E-AC-3 only passed through to a receiver that takes them: not promised, so they go by HLS, which converts them).
 * Anything else (MKV, MOV, other codecs) goes by HLS. A model Core cannot tell is taken as the plainest device.
 */
import { hlsPath, partOf, type PlexMeta, type StreamChoice } from '../airplay/stream.ts';
import { castForm, ownScreen, type CastForm } from '../devices.ts';

/** The models Google promises HEVC for, as they name themselves (`md`). */
export const HEVC_MODELS = new Set(['Chromecast Ultra', 'Chromecast with Google TV', 'Google TV Streamer']);
const DIRECT_CONTAINERS = new Set(['mp4', 'm4v']);
const DIRECT_AUDIO = new Set(['aac', 'mp3']);
/**
 * The players Google promises H.264 up to level 5.1 ("Supported Media for Google Cast", read Nov 22, 2026: Chromecast
 * with Google TV 5.1, Google TV Streamer 5.2; 5.1 is taken for both). Chromecast Ultra and the 3rd generation: 4.2.
 */
const H264_51_MODELS = new Set(['Chromecast with Google TV', 'Google TV Streamer']);
/** H.264 profiles every Cast device is promised (8-bit only): "High Profile up to level 4.1" on the oldest. */
const H264_PROFILES = new Set(['baseline', 'constrained baseline', 'main', 'high']);

/** A Cast play's film, and how its picture goes: copied as it is (the file, or Plex's HLS "direct stream"), or made anew by Plex. */
export type CastChoice = StreamChoice & { picture: 'copied' | 'converted'; pictureWhy: string };

/** The film's picture as Plex lists it (its first video stream): fixed words and numbers only, for the choice and the trace. */
export function pictureOf(meta: PlexMeta): { codec: string; profile: string | null; level: number | null; bitDepth: number | null; width: number | null; height: number | null; fps: number | null } {
  const p = partOf(meta);
  const v = (meta.Media?.[0]?.Part?.[0]?.Stream ?? []).find((x) => x.streamType === 1);
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : typeof x === 'string' && /^\d+(\.\d+)?$/.test(x) ? Number(x) : null);
  // Plex says a level as 41 (or 4.1 from some files): kept as Plex's own number, 41.
  const lv = num(v?.level);
  return {
    codec: p?.video ?? 'unknown',
    profile: typeof v?.profile === 'string' && /^[\w .-]{1,30}$/.test(v.profile) ? v.profile.toLowerCase() : null,
    level: lv === null ? null : lv < 10 ? Math.round(lv * 10) : Math.round(lv),
    bitDepth: num(v?.bitDepth),
    width: num(v?.width),
    height: num(v?.height),
    fps: num(v?.frameRate),
  };
}
export function pictureWords(pic: ReturnType<typeof pictureOf>): string {
  return [pic.codec, pic.profile, pic.level !== null ? `level ${pic.level}` : null, pic.bitDepth !== null ? `${pic.bitDepth}-bit` : null, pic.width && pic.height ? `${pic.width}x${pic.height}` : null, pic.fps !== null ? `${Math.round(pic.fps * 1000) / 1000} fps` : null].filter(Boolean).join(', ');
}

/**
 * Whether the picture is copied as it is or made anew by Plex, and why, in fixed words (backlog item 9).
 *
 * The Pixel Tablet (Nov 19) took Plex's HLS with the file's own H.264 picture copied (mkv, h264, aac), fetched the
 * first piece and said LOAD_FAILED, three times; every play that worked on a Cast device at home had a picture Plex
 * had made (HEVC or MPEG-4 converted to H.264). So: a device that is its own screen (a tablet, a hub: castForm), and a
 * device that refused a copied picture before (`convert`), get Plex's picture; so does a picture beyond what Google
 * promises every Cast device (H.264 8-bit baseline, main or high, up to level 4.1; 4.2 on the HEVC models).
 */
export function pictureChoice(pic: ReturnType<typeof pictureOf>, model: string | null, convert: boolean): { copy: boolean; why: string } {
  if (convert) return { copy: false, why: 'the device did not play a copied picture before' };
  const form: CastForm = castForm(model);
  if (ownScreen(form)) return { copy: false, why: `a ${form === 'display' ? 'hub' : form} with Google Cast: its own screen` };
  return promised(pic, model);
}
/** Whether a picture is one Google promises the device as it is (H.264 8-bit, baseline to high, up to level 4.1 or 4.2). */
function promised(pic: ReturnType<typeof pictureOf>, model: string | null): { copy: boolean; why: string } {
  if (pic.codec !== 'h264') return { copy: false, why: `not H.264 (${pic.codec}): Plex converts it` };
  if (pic.bitDepth !== null && pic.bitDepth > 8) return { copy: false, why: `${pic.bitDepth}-bit` };
  if (pic.profile !== null && !H264_PROFILES.has(pic.profile)) return { copy: false, why: `profile ${pic.profile}` };
  const top = model && H264_51_MODELS.has(model) ? 51 : model && HEVC_MODELS.has(model) ? 42 : 41;
  if (pic.level !== null && pic.level > top) return { copy: false, why: `level ${pic.level} above ${top}` };
  return { copy: true, why: 'H.264 every Cast device is promised' };
}

export function chooseCastStream(meta: PlexMeta, ratingKey: string, startSec: number, session: string, model: string | null, o: { convert?: boolean } = {}): CastChoice | null {
  const p = partOf(meta);
  if (!p) return null;
  const durationSec = typeof meta.duration === 'number' && meta.duration > 0 ? meta.duration / 1000 : null;
  const why = `${p.container}, ${p.video}, ${p.audio}`;
  const pic = pictureOf(meta);
  // The file as it is: an H.264 picture Google promises (a tablet or a hub too: an MP4 file is Google's plainest
  // case), or HEVC on a model promised it; never to a device that did not play a copied picture before.
  // The mark (`convert`) is about a copied H.264 picture: an HEVC file on a model promised HEVC never loses its own.
  const video = (p.video === 'h264' && !o.convert && promised(pic, model).copy) || ((p.video === 'hevc' || p.video === 'h265') && !!model && HEVC_MODELS.has(model));
  if (p.key && DIRECT_CONTAINERS.has(p.container) && video && DIRECT_AUDIO.has(p.audio)) return { how: 'direct', path: p.key, durationSec, why, picture: 'copied', pictureWhy: 'the file as it is' };
  // By HLS: an H.264 picture copied ("direct stream") only when pictureChoice allows it; any other picture Plex makes
  // anew as H.264 all the same (the transcode target says H.264 only).
  const pc = pictureChoice(pic, model, !!o.convert);
  // From the film's 0 always: the device is told where to start (`startSec` is not Plex's offset any more, 0.9.280).
  void startSec;
  return { how: 'hls', path: hlsPath(ratingKey, 0, session, 'cast', p.video === 'h264' && !pc.copy ? { convertVideo: true } : {}), durationSec, why, session, offsetSec: 0, picture: pc.copy ? 'copied' : 'converted', pictureWhy: pc.why };
}

/**
 * The path on Plex of the film's Hebrew subtitles file (an external `.srt`, as the subtitles' engine writes it beside
 * the film: Plex lists it as a stream of its own, `/library/streams/<id>`), or null. Subtitles inside the file are not
 * taken: Core cannot read them out without converting the film.
 */
export function hebrewSubtitle(meta: PlexMeta): string | null {
  const streams = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  const s = streams.find((x) => x.streamType === 3 && /^(he|heb|iw)$/i.test(x.languageCode ?? '') && /^(srt|subrip)$/i.test(x.codec ?? '') && typeof x.key === 'string' && /^\/library\/streams\/\d+$/.test(x.key));
  return s?.key ?? null;
}

/** A subtitle track a Cast play can carry: a text file Plex has for the title (SRT), served by Core as WebVTT. */
export interface TextTrack {
  streamId: number;
  path: string;
  language: string;
  label: string;
}
const lang2 = (code: string | undefined) => {
  const c = (code ?? '').toLowerCase();
  return c === 'heb' || c === 'iw' || c === 'he' ? 'he' : c === 'eng' || c === 'en' ? 'en' : /^[a-z]{2,3}$/.test(c) ? c.slice(0, 2) : 'und';
};
const label = (s: { displayTitle?: string; title?: string; languageCode?: string }) => (s.displayTitle || s.title || s.languageCode || '?').replace(/[\u0000-\u001f]/g, '').slice(0, 60);

/**
 * The subtitle tracks a Cast play carries (at most four): each text file Plex lists for the title (`.srt` beside it,
 * Plex's own key), Hebrew first, then in Plex's order. A subtitle drawn in pictures (PGS, VobSub) or one inside the file
 * cannot be read out without converting the film: not offered.
 */
export function textTracks(meta: PlexMeta): TextTrack[] {
  const streams = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  const ok = streams.filter((x) => x.streamType === 3 && /^(srt|subrip)$/i.test(x.codec ?? '') && typeof x.key === 'string' && /^\/library\/streams\/\d+$/.test(x.key));
  const he = ok.filter((x) => lang2(x.languageCode) === 'he');
  // Plex's stream id, or the number of its key (the same number).
  return [...he, ...ok.filter((x) => !he.includes(x))].slice(0, 4).map((x) => ({ streamId: typeof x.id === 'number' ? x.id : Number(x.key!.split('/').pop()), path: x.key!, language: lang2(x.languageCode), label: label(x) }));
}
/** The sound tracks of the title (Plex's list), with the one Plex has chosen. */
export function audioTracks(meta: PlexMeta): { streamId: number; label: string; selected: boolean }[] {
  const streams = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  return streams.filter((x) => x.streamType === 2 && typeof x.id === 'number').map((x) => ({ streamId: x.id!, label: label(x), selected: x.selected === true }));
}
/** The id of the title's first file part (where Plex keeps the chosen tracks), or null. */
export const partIdOf = (meta: PlexMeta) => (typeof meta.Media?.[0]?.Part?.[0]?.id === 'number' ? meta.Media[0].Part[0].id! : null);
