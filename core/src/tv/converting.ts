/**
 * Plex converting what plays. A film the TV cannot play as it is gets converted by Plex while it plays; when the
 * Mac converts at about the speed of the film itself, the film stops and starts (Nov 15: a 4K film decoded in
 * software, converted at 1.0x). Here: what Plex says about the conversion of what a player plays, when the mini
 * player is told that the Mac barely keeps up, and the report's lines. Reads only.
 *
 * Why a session can carry no conversion while one runs (the report of Nov 15 printed "decision=?" and no
 * conversion line): for a TV that CineHarbor follows, Plex lists the entry made by Core's own progress reports
 * (player `cineharbor-tv-<player>`, tv/relay.ts). Plex ties a conversion to the session of the device that asked
 * for it, so that entry has neither a decision nor a `TranscodeSession`. The conversion is on the TV's own entry
 * when Plex lists one, and otherwise only in Plex's list of running conversions (`/transcode/sessions`), which
 * does not name a player: it is taken for this player only when one conversion runs and one player plays.
 */
import { maskPrivate } from '../system/hostreport.ts';

export type Conversion = {
  /** Plex's own words: `transcode`, `copy`, `directplay`. */
  video: string | null;
  audio: string | null;
  /**
   * How fast Plex converts, in times the film's own speed. Null when Plex does not say: a figure that is missing,
   * and a 0 (the report of Nov 15 evening printed "speed: 0" for a conversion that was running: Plex's 0 is "no
   * figure", and read as a figure it kept "barely keeping up" from ever being said).
   */
  speed: number | null;
  /** Plex holds the conversion back because it is far enough ahead. */
  throttled: boolean | null;
  hwRequested: boolean | null;
  hwFull: boolean | null;
  sourceVideo: string | null;
  sourceAudio: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  reason: string | null;
  /** Plex says the conversion has ended (its speed then stands at its last figure). */
  complete: boolean | null;
  /** What Plex does with the subtitles, in its own word: `burn` (drawn into the picture), `copy`, … */
  subtitles: string | null;
  /** How far into the title the conversion has got (ms), when Plex says it in either of its two forms. */
  convertedTo: number | null;
  /**
   * Taken from Plex's list of running conversions, which names no player, not from this player's own entry: it is
   * this player's only by counting. Whoever says something about the player from it asks more of it first.
   */
  fromList?: true;
};

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** Plex sends figures as numbers in one form of its answer and as text in another. */
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : v === 1 || v === '1' || v === 'true' ? true : v === 0 || v === '0' || v === 'false' ? false : null);

/**
 * One `TranscodeSession` of Plex, reduced to what is used. Null when it is not one.
 * `duration`: the length (ms) of the title, for a conversion that says its progress but not its own length.
 */
export function readConversion(el: unknown, duration?: number | null): Conversion | null {
  // (An element with several entries comes as a list: the first is the one.)
  const t = (Array.isArray(el) ? el[0] : el) as Record<string, unknown> | null | undefined;
  if (!t || typeof t !== 'object' || (text(t.videoDecision) == null && text(t.audioDecision) == null)) return null;
  // Plex's own reason, in whichever field of the element names one.
  const reason = Object.entries(t).find(([k, v]) => /reason/i.test(k) && text(v))?.[1];
  // How far it got: the last second it holds (`maxOffsetAvailable`, seconds), else its progress (percent) of the length.
  const last = num(t.maxOffsetAvailable);
  const progress = num(t.progress);
  const length = num(t.duration) ?? (duration != null && duration > 0 ? duration : null);
  const convertedTo = last != null && last > 0 ? Math.round(last * 1000) : progress != null && progress > 0 && length != null ? Math.round((progress / 100) * length) : null;
  const speed = num(t.speed);
  return {
    video: text(t.videoDecision),
    audio: text(t.audioDecision),
    speed: speed != null && speed > 0 ? speed : null,
    throttled: bool(t.throttled),
    hwRequested: bool(t.transcodeHwRequested),
    hwFull: bool(t.transcodeHwFullPipeline),
    sourceVideo: text(t.sourceVideoCodec),
    sourceAudio: text(t.sourceAudioCodec),
    videoCodec: text(t.videoCodec),
    audioCodec: text(t.audioCodec),
    // Plex's own words, whatever they are: what can name a person, a computer or a folder is masked, and it is cut short.
    reason: text(reason) ? maskPrivate(text(reason)!).slice(0, 200) : null,
    complete: bool(t.complete),
    subtitles: text(t.subtitleDecision),
    convertedTo,
  };
}

type Entry = { Player?: { machineIdentifier?: unknown }; TranscodeSession?: unknown };
const entries = (sessions: unknown): Entry[] | null => {
  const list = (sessions as { MediaContainer?: { Metadata?: unknown } } | null | undefined)?.MediaContainer?.Metadata;
  return Array.isArray(list) ? (list as Entry[]) : null;
};
/** The player an entry stands for: Core's own progress reports (`cineharbor-tv-<player>`) stand for that player. */
const playerOf = (e: Entry) => (typeof e?.Player?.machineIdentifier === 'string' ? e.Player.machineIdentifier.replace(/^cineharbor-tv-/, '') : null);

/** Does one of this player's entries in the sessions answer carry a conversion? (Then Plex's list need not be asked.) */
export const saysConversion = (sessions: unknown, playerId: string) => (entries(sessions) ?? []).some((e) => playerOf(e) === playerId && readConversion(e.TranscodeSession));

/**
 * The conversion of what this player plays, or null: none, or it cannot be told (rule 6: an answer that failed or
 * does not say is never read as "not converting" by anybody who would act on it; here null only means no line).
 * `running`: Plex's list of running conversions (`/transcode/sessions`), null when it was not read.
 * `duration`: the length (ms) of what the player plays, when known.
 */
export function conversionOf(sessions: unknown, playerId: string, running: unknown[] | null, duration?: number | null): Conversion | null {
  const list = entries(sessions);
  if (!list) return null;
  const mine = list.filter((e) => playerOf(e) === playerId);
  if (!mine.length) return null;
  for (const e of mine) {
    const c = readConversion(e.TranscodeSession, duration);
    if (c) return c;
  }
  // Only entries without one. Plex's list names no player: one conversion and one player is the only sure case.
  const players = new Set(list.map(playerOf).filter(Boolean));
  if (!running || running.length !== 1 || players.size !== 1) return null;
  // And only a conversion that can be the one that plays: Plex also lists one made for a download to a phone, and
  // one that has ended. Not ended; made for playing, when Plex says what for; as long as the title, when both say.
  const t = (running[0] ?? {}) as Record<string, unknown>;
  if (bool(t.complete) === true) return null;
  if (text(t.context) && text(t.context) !== 'streaming') return null;
  const length = num(t.duration);
  if (length != null && duration != null && duration > 0 && Math.abs(length - duration) > 1000) return null;
  const c = readConversion(t, duration);
  return c ? { ...c, fromList: true } : null;
}

/** A converted film counts as slow under this many times its own speed (at 1.0 every hiccup stops the film). */
export const SLOW_SPEED = 1.2;
/** Two slow reads in a row this far apart, before anything is said: one slow read at the start of a film says nothing. */
export const SLOW_FOR_MS = 20_000;

/** Slow reads further apart than this are not "in a row" (the page was closed in between): the count starts over. */
export const SLOW_GAP_MS = 90_000;

/** With no speed said: the conversion counts as close behind the film when it is less than this far ahead of it. */
export const SLOW_LEAD_MS = 30_000;
/**
 * A conversion up to this far behind the play position counts as a lead of 0: the two figures are read at slightly
 * different moments, and a film that waits for its conversion is the worst case, which must be seen. Further
 * behind, the figures do not fit each other (right after a jump): no reading.
 */
export const BEHIND_OK_MS = 15_000;
/** In the last part of a title nothing is slow: the conversion has reached the end, and its lead can only shrink. */
export const END_QUIET_MS = 60_000;

/**
 * Per player: since when every read of what it plays was slow, and when the last one was. In memory only.
 * A read is slow in one of two ways. Plex says a speed: under `SLOW_SPEED`. Plex says none (it may truly not say
 * it): the conversion is under `SLOW_LEAD_MS` ahead of the play position, and over the reads in a row that lead
 * does not grow as fast as a conversion at `SLOW_SPEED` would make it grow. Neither can be read: not slow (never a guess).
 */
export class SlowConversions {
  private since = new Map<string, { ratingKey: string; at: number; last: number; lead: number | null }>();
  /** What was said of each player at its last read that told something, and of which title. */
  private said = new Map<string, { ratingKey: string; out: ReturnType<SlowConversions['judge']> }>();

  /**
   * The mini player's `converting` for one read: null when nothing is converted (or nothing is known); the video
   * converted: whether the Mac barely keeps up, `burn` when Plex also draws the subtitles into the picture, and
   * `light` when the Mac's video chip does the whole conversion (nothing to say unless it is slow);
   * only the sound converted: `{ video: false, sound: true, slow: false }`. A conversion that has ended, and one
   * from Plex's list that cannot be shown to be this film's, count as none.
   * `position`: where the film is now (ms), when known. `duration`: the title's length (ms), when known.
   */
  step(playerId: string, ratingKey: string, state: string, read: Conversion | null, now: number, position?: number | null, duration?: number | null): { video: boolean; slow: boolean; burn?: true; sound?: true; light?: true } | null {
    // A sound decision and no video decision at all: this read does not say whether the video is converted. Nothing
    // changes: the line stays as the read before had it, and the slow count is not started over (no flapping).
    if (read && read.video == null && read.audio != null) {
      const kept = this.said.get(playerId);
      return kept && kept.ratingKey === ratingKey ? kept.out : null;
    }
    // A conversion that says nothing about this player right now counts as none for this read: one Plex says has
    // ended (the film plays on from what is ready; nothing is being converted), and one taken from Plex's list that
    // cannot be shown to be this film's: it must say how far it got, and that must not be more than a little behind
    // where the film is. (Found by the second check: a conversion another device left in the list, standing far
    // behind a film that plays as it is, was said as "Plex is converting this film".)
    const mine = !!read && read.complete !== true && (!read.fromList || (read.convertedTo != null && position != null && read.convertedTo >= position - BEHIND_OK_MS));
    const out = this.judge(playerId, ratingKey, state, mine ? read : null, now, position, duration);
    this.said.set(playerId, { ratingKey, out });
    return out;
  }

  private judge(playerId: string, ratingKey: string, state: string, c: Conversion | null, now: number, position?: number | null, duration?: number | null): { video: boolean; slow: boolean; burn?: true; sound?: true; light?: true } | null {
    const atEnd = position != null && duration != null && duration > 0 && duration - position < END_QUIET_MS;
    const running = c?.video === 'transcode' && c.throttled !== true && c.complete !== true && state !== 'paused' && state !== 'buffering' && !atEnd;
    // How far ahead of the film the conversion is: only when Plex says no speed, and both figures fit each other.
    const ahead = running && c.speed == null && c.convertedTo != null && position != null && c.convertedTo >= position - BEHIND_OK_MS ? Math.max(0, c.convertedTo - position) : null;
    const slowRead = running && (c.speed != null ? c.speed < SLOW_SPEED : ahead != null && ahead < SLOW_LEAD_MS);
    if (!slowRead) this.since.delete(playerId);
    // Only the sound is converted (the video is copied or played as it is): said as such, light work, never slow
    // and never `burn`. (A page from before this shape reads `slow` only, and shows nothing.)
    if (c?.video !== 'transcode') return c?.audio === 'transcode' ? { video: false, sound: true, slow: false } : null;
    const burn = c.subtitles != null && /burn/i.test(c.subtitles) ? { burn: true as const } : {};
    // Decoded and encoded by the Mac's video chip from end to end: light work (1 December 2026: a 4K film with
    // Hebrew subtitles burned in took a quarter of one processor, held back by Plex, and the player said "heavy").
    const light = c.hwFull === true ? { light: true as const } : {};
    if (!slowRead) return { video: true, slow: false, ...burn, ...light };
    const kept = this.since.get(playerId);
    let first = kept && kept.ratingKey === ratingKey && now - kept.last <= SLOW_GAP_MS && (kept.lead == null) === (ahead == null) ? kept : { ratingKey, at: now, last: now, lead: ahead };
    // The lead grows fast enough: the Mac is getting ahead, and the count starts over from this read.
    if (ahead != null && first.lead != null && ahead - first.lead > (now - first.at) * (SLOW_SPEED - 1)) first = { ratingKey, at: now, last: now, lead: ahead };
    this.since.set(playerId, { ...first, last: now });
    return { video: true, slow: now - first.at >= SLOW_FOR_MS, ...burn, ...light };
  }
}

/** A session entry as far as `subtitleWay` reads it. */
type WayEntry = { Player?: { machineIdentifier?: unknown }; Media?: { Part?: { Stream?: { streamType?: unknown; selected?: unknown; decision?: unknown }[] }[] }[] };

/**
 * The report's line for one playing session: did the subtitles reach the player as text (it draws them itself), were
 * they burned into the picture by Plex's conversion, or are none chosen? (18 November 2026: Hebrew subtitles showed
 * their punctuation at the wrong end on a TV, and only Plex's log told that its conversion had drawn them.) From
 * Plex's own words only: the conversion's subtitle decision, the chosen stream's decision, and whether anything is
 * converted. `conv`: this session's conversion (`conversionOf`); `running`: Plex's list of conversions, null when not
 * read. Core's own entry for a TV it follows (`cineharbor-tv-…`) carries nothing of the TV's play: "nothing is
 * converted" is said for it only from a list that was read and is empty (rule 6).
 */
export function subtitleWay(entry: WayEntry, conv: Conversion | null, running: unknown[] | null): string {
  const stream = entry.Media?.[0]?.Part?.[0]?.Stream;
  const said = conv?.subtitles ?? null;
  if (said != null && /burn/i.test(said)) return 'subtitles: burned into the picture by Plex’s conversion';
  if (!Array.isArray(stream)) return said != null ? `subtitles: as text (Plex’s conversion carries them: ${said.replace(/[^\w -]/g, '')})` : 'subtitles: not known (Plex lists no streams for this session)';
  const chosen = stream.find((x) => Number(x.streamType) === 3 && (x.selected === true || x.selected === 1 || x.selected === '1' || typeof x.decision === 'string'));
  if (chosen && typeof chosen.decision === 'string' && /burn/i.test(chosen.decision)) return 'subtitles: burned into the picture by Plex’s conversion';
  if (said != null) return `subtitles: as text (Plex’s conversion carries them: ${said.replace(/[^\w -]/g, '')})`;
  if (!chosen) return 'subtitles: none';
  if (conv && conv.complete !== true) return 'subtitles: as text (not part of Plex’s conversion: the player fetches them)';
  const followed = typeof entry.Player?.machineIdentifier === 'string' && entry.Player.machineIdentifier.startsWith('cineharbor-tv-');
  if (followed) {
    if (!Array.isArray(running)) return 'subtitles: not known (Plex’s list of conversions was not read)';
    if (running.length > 0) return 'subtitles: not known (a conversion runs that cannot be tied to this player)';
  }
  return 'subtitles: as text (nothing is converted: the player draws them)';
}

const yesNo = (v: boolean | null) => (v == null ? 'not said' : v ? 'yes' : 'no');

/** The report's lines for one session (no title, no name). `position`: where the film is (ms), when the session says it. */
export function conversionLines(c: Conversion | null, position?: number | null): string[] {
  if (!c) return ['conversion: none that Plex lists for this session'];
  const how = (decision: string | null, from: string | null, to: string | null) =>
    decision === 'transcode' ? `converted (from ${from ?? '?'} to ${to ?? '?'})` : decision === 'copy' ? 'copied' : decision === 'directplay' ? 'played as it is' : decision ? decision.replace(/[^\w -]/g, '') : 'not said';
  return [
    `video: ${how(c.video, c.sourceVideo, c.videoCodec)}`,
    `sound: ${how(c.audio, c.sourceAudio, c.audioCodec)}`,
    `speed: ${c.speed ?? 'not said'} · throttled: ${yesNo(c.throttled)} · hardware: asked ${yesNo(c.hwRequested)} / used for the whole conversion ${yesNo(c.hwFull)}`,
    // With no speed said, this is what "barely keeping up" is told from (SlowConversions).
    ...(c.convertedTo != null ? [`converted up to: ${Math.round(c.convertedTo / 1000)} s${position == null ? '' : c.convertedTo >= position ? ` · ${Math.round((c.convertedTo - position) / 1000)} s ahead of the play position` : ` · behind the play position by ${Math.round((position - c.convertedTo) / 1000)} s`}`] : []),
    ...(c.subtitles != null && /burn/i.test(c.subtitles) ? ['subtitles: burned into the picture'] : []),
    ...(c.reason ? [`Plex's reason: ${c.reason}`] : []),
  ];
}

/**
 * Why Plex converts, in its own words, from the lines of its log about choosing how to play ("MDE: <title>:
 * <reason>"). Only what follows the title is kept, each reason once, the last five.
 */
export function plexReasons(logLines: string[]): string[] {
  const out: string[] = [];
  for (const l of logLines) {
    const said = /MDE: (.*)$/.exec(l)?.[1];
    if (!said) continue;
    // The title comes before the last ": ". A line without one cannot be told from a title: it is not printed.
    const cut = said.lastIndexOf(': ');
    if (cut < 0) continue;
    const reason = said.slice(cut + 2).trim();
    if (!/direct play|direct stream|profile|limitation|not supported|unsupported|cannot|can't|disabled|bitrate|exceed/i.test(reason)) continue;
    const at = out.indexOf(reason);
    if (at >= 0) out.splice(at, 1);
    out.push(reason);
  }
  // The newest last.
  return out.slice(-5);
}
