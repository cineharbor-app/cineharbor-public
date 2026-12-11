/** "Stop everything" as the page sees it: Core's answer (core/src/system/quietall.ts `status`), and its words for a time. */
export interface QuietStatus {
  phase: 'idle' | 'waiting' | 'stopping' | 'stopped' | 'starting';
  /** Private sites' torrents still owing seeding, the longest first; `untilRatio`: downloaded in part, until ratio 1:1. */
  owing: { name: string; minutesLeft: number; untilRatio?: boolean }[];
  /** The engines are being stopped or started right now. */
  working?: boolean;
  /** Why it is not moving on (a move or organizing running, the engines down, another disk disconnected). */
  blocked?: string;
  /** Why the last try to stop the engines failed. */
  error?: string;
  ejected?: string[];
  notEjected?: string[];
  /** While stopped: the external disks mounted right now. */
  connected?: string[];
  /** "starting" after a cancel: nothing was stopped, the downloads are waiting to be resumed. */
  cancelled?: boolean;
  /** The wait holds the stop until the seeding guard's first round since CineHarbor started (up to a minute). */
  guardFirst?: boolean;
  /**
   * While idle or in an ordinary wait: what a short break can promise now (`ShortOffer`). In a short break: the break
   * itself (`ShortBreak`, told apart by its `shownBy`).
   */
  short?: ShortOffer | ShortBreak;
  /** A reminder on Telegram can reach the owner (linked, and operation or problem messages on). */
  reminder?: boolean;
  /** The short break's time has passed, by Core's clock. */
  late?: boolean;
  /** Why a short break did not begin (Core keeps it half an hour; `told` once Telegram said it). */
  turnedBack?: { code: string; by?: number; name?: string; at: number; fromWait?: boolean; wasPaused?: boolean; told?: boolean };
  /** An ordinary wait held by a private site's torrent qBittorrent is checking, or one completing a missing part: its name. */
  settling?: string;
  /** With `settling`: that torrent is completing a missing part (whole once, mending itself), not being checked. */
  settlingMending?: boolean;
  /** Idle or an ordinary wait, and the torrent list tells nothing now (empty or still loading). */
  listNotWhole?: boolean;
  /** Core's read of the download program's list got no answer just now: what is owed is not known. The button stays: the stop reads for itself. */
  listNotKnown?: boolean;
}

/**
 * What a short break can promise now (core/src/system/quietall.ts `ShortTime`): `by` (ms), the time "Start everything
 * again" must be pressed by (`null`: nothing is owed), or why not (`from`: not before then; `part`, `downloading`: no
 * time can be told).
 */
export type ShortOffer =
  | { by: number | null; name?: string }
  | { not: string; name?: string; from?: number; part?: boolean; downloading?: boolean };
/** A short break chosen: `shownBy`, the time its question showed; `by`, the time kept once it stops (null: nothing was owed). */
export interface ShortBreak {
  shownBy: number;
  at: number;
  by?: number | null;
  name?: string;
  fromWait?: boolean;
}

export const quietStatus = () => fetch('/api/quiet-all').then((r) => r.json() as Promise<QuietStatus>);

type T = (key: string, options?: Record<string, unknown>) => string;

const pad = (n: number) => String(n).padStart(2, '0');
/** Midnight of a day, to count days by the calendar (a day of 23 or 25 hours, when the clock changes, is one day). */
const dayOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/**
 * When a wait of `minutes` from `now` ends, in words: a day and an hour on a 24-hour clock, in the device's time
 * zone ("tomorrow at about 14:30"). Under an hour it is minutes; more than three hours away the hour is rounded to
 * the half hour, so it does not promise what it cannot.
 */
export function whenText(minutes: number, now: Date, t: T, lang: string): string {
  if (minutes < 60) {
    // Core counts whole minutes, at least 1: the last one is "a minute", not "1 minutes".
    const n = Math.ceil(minutes);
    return n <= 1 ? t('quiet.when.minute') : t('quiet.when.minutes', { n });
  }
  let at = new Date(Math.round((now.getTime() + minutes * 60_000) / 60_000) * 60_000);
  if (minutes > 180) {
    at = new Date(at);
    at.setMinutes(Math.round(at.getMinutes() / 30) * 30, 0, 0);
  }
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const days = Math.round((dayOf(at) - dayOf(now)) / 86_400_000);
  const locale = lang === 'he' ? 'he-IL' : 'en-US';
  if (days <= 0) return t('quiet.when.today', { time });
  if (days === 1) return t('quiet.when.tomorrow', { time });
  if (days <= 6) {
    // Hebrew names a day "יום שישי"; the sentence already says "ביום".
    const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(at).replace(/^יום /, '');
    return t('quiet.when.days', { weekday, time, n: days });
  }
  return t('quiet.when.date', { date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long' }).format(at), time });
}

/**
 * A time the owner must keep (the short break's), or a "not before" time, in words: a day and an hour on a 24-hour clock,
 * in the device's time zone, never "about". Said as Core gives it: the time to start again is on the half hour already
 * (and "not before" on the minute, rounded up), so the card, the question and Telegram say the same time, which never moves.
 */
export function byText(at: number, now: Date, t: T, lang: string): string {
  const d = new Date(at);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const days = Math.round((dayOf(d) - dayOf(now)) / 86_400_000);
  const locale = lang === 'he' ? 'he-IL' : 'en-US';
  if (days === 0) return t('quiet.by.today', { time });
  if (days === 1) return t('quiet.by.tomorrow', { time });
  if (days === -1) return t('quiet.by.yesterday', { time });
  if (days > 1 && days <= 6) {
    // Hebrew names a day "יום ראשון"; the words already say "יום".
    const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(d).replace(/^יום /, '');
    return t('quiet.by.days', { weekday, time });
  }
  return t('quiet.by.date', { date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long' }).format(d), time });
}

/** Where a torrent's name goes in a sentence of the card: the card puts it there isolated, left to right. */
export const NAME = '\uE000';
/** A sentence of the card, with `NAME` where `name` goes. */
export interface Said {
  text: string;
  name?: string;
}
/** A sentence as read, the name in its place. */
export const plain = (x: Said) => x.text.replace(NAME, x.name ?? '');
const said = (text: string, name?: string): Said => (name ? { text, name } : { text });

const isBreak = (x: QuietStatus['short']): x is ShortBreak => !!x && 'shownBy' in x;
/** The short break under way, if this is one (its `by` is a number once its time is kept). */
export const shortBreak = (s: QuietStatus): ShortBreak | null => (isBreak(s.short) ? s.short : null);
const HOUR = 3_600_000;

/**
 * What the card offers as a short break while idle or in an ordinary wait: the time to show (and send back as the
 * time shown) with its line, or the button off with one short reason. Null where there is no choice to make: nothing
 * owed (the ordinary stop begins at once), no answer about it, or a short break already chosen.
 */
export function shortOffer(s: QuietStatus, now: Date, t: T, lang: string): { by: number; line: Said } | { off: Said } | null {
  const o = s.short;
  if ((s.phase !== 'idle' && s.phase !== 'waiting') || !s.owing.length || !o || isBreak(o)) return null;
  if ('by' in o) return typeof o.by === 'number' ? { by: o.by, line: said(t('quiet.short.line', { by: byText(o.by, now, t, lang) })) } : null;
  const n = { name: NAME };
  const idle = s.phase === 'idle';
  // A list that tells nothing: on idle a refusal of its own (something is owed, so the list is not empty but still loading, and
  // the button under which it stands cannot be pressed: "if you press" would speak of the wrong one); in a wait, what it is doing.
  if (o.not === 'checking') return { off: said(t(s.listNotWhole ? (idle ? 'quiet.short.listLoading' : 'quiet.listNotWhole') : 'quiet.short.checking')) };
  if (o.not === 'site') return { off: said(t('quiet.short.site')) };
  // A refusal says what to do next (on idle; in an ordinary wait he is waiting already): "Stop everything" only after what
  // the ordinary stop does wait for (too close, in part, a check, a mend); after a download, to wait for it; after what
  // cannot be told, that a short break is not possible while it is so (trying later does not help: it does not pass by itself).
  const next = (key: 'useOrdinary' | 'waitDownload' | 'notWhileSo') => (idle ? t(`quiet.short.${key}`) : '');
  if (o.not === 'settling' && o.name) return { off: said(t('quiet.short.settling', n) + next('useOrdinary'), o.name) };
  if (o.not === 'mending' && o.name) return { off: said(t('quiet.short.mending', n) + next('useOrdinary'), o.name) };
  if (o.not === 'tight' && o.name) {
    if (o.downloading) return { off: said(t('quiet.short.downloading', n) + next('waitDownload'), o.name) };
    if (o.part) return { off: said(t('quiet.short.part', n) + next('useOrdinary'), o.name) };
    if (typeof o.from === 'number') return { off: said(t('quiet.short.tight', { ...n, from: byText(o.from, now, t, lang) }) + next('useOrdinary'), o.name) };
  }
  // `unknown`, or what this page cannot read: it cannot be told how long they can wait, so it is not offered.
  return { off: o.name ? said(t('quiet.short.unknown', n) + next('notWhileSo'), o.name) : said(t('quiet.short.unknownAny') + next('notWhileSo')) };
}

/**
 * The card's line with nothing listed as owed. An ordinary wait: the seeding guard's first round, a list that tells
 * nothing (empty or loading: up to ten minutes), or "Stopping everything…". Idle, above the one button: what is owed is
 * being found out, the list tells nothing (what pressing the only button would do), a private site's torrent is being checked or is
 * completing a missing part (each: pressed now, the stop would wait for it), or the stop begins at once.
 */
export function nothingOwedLine(s: QuietStatus, t: T): Said {
  // Not "nothing is owed": nobody said. (Idle: the button under it stays, the stop finds out for itself.)
  if (s.listNotKnown) return said(t('offline.unknownNow'));
  if (s.phase === 'waiting') return said(s.guardFirst ? t('quiet.waitGuard') : s.listNotWhole ? t('quiet.listNotWhole') : t('quiet.stopping'));
  const o = s.short && !isBreak(s.short) && 'not' in s.short ? s.short : null;
  if (o?.not === 'checking') return said(t(s.listNotWhole ? 'quiet.short.ifListNotWhole' : 'quiet.short.checking'));
  if (o?.not === 'settling' && o.name) return said(t('quiet.short.ifNowChecking', { name: NAME }), o.name);
  if (o?.not === 'mending' && o.name) return said(t('quiet.short.ifNowMending', { name: NAME }), o.name);
  return said(t('quiet.ifNowAtOnce'));
}

/**
 * An ordinary wait held by a private site's torrent qBittorrent is checking, or one completing a missing part: which one, and which of
 * the two, under the list (also when it is empty). An older Core says no `settlingMending`: its line is the check's.
 */
export function settlingLine(s: QuietStatus, t: T): Said | null {
  return s.phase === 'waiting' && s.settling && !shortBreak(s) ? said(t(s.settlingMending ? 'quiet.mending' : 'quiet.settling', { name: NAME }), s.settling) : null;
}

/** The question before a short break: the time the card showed, and whether a reminder will come. */
export function shortQuestion(by: number, reminder: boolean | undefined, now: Date, t: T, lang: string): string {
  return t('quiet.short.confirm', { by: byText(by, now, t, lang), reminder: t(reminder ? 'quiet.short.reminderOn' : 'quiet.short.reminderOff') });
}

/** The short break's time has passed: by Core's clock, or by this device's (whichever says so first). */
const isLate = (s: QuietStatus, by: number, now: Date) => !!s.late || now.getTime() >= by;

/**
 * The card's lines of a short break under way: `head` while it stops (in place of the ordinary stop's line), `time`
 * by when everything must start again, or, past it, what to do now (`red`: in its last hour and past it). Null for the
 * ordinary stop, and for a short break with nothing owed (it is the ordinary stop, with no time).
 */
export function breakLines(s: QuietStatus, now: Date, t: T, lang: string): { head?: Said; time?: Said; red: boolean; late?: boolean } | null {
  const b = shortBreak(s);
  if (!b || b.by === null) return null;
  const head = s.phase === 'waiting' || s.phase === 'stopping' ? said(t('quiet.short.stopping')) : undefined;
  if (typeof b.by !== 'number') return head ? { head, red: false } : null;
  const by = byText(b.by, now, t, lang);
  const late = isLate(s, b.by, now);
  if (s.phase === 'starting') {
    // "Start everything again" was pressed: the time is only said again if it passes before the engines are up.
    if (s.cancelled || !late) return null;
    return { time: said(t('quiet.short.lateStarting', { by })), red: true, late: true };
  }
  if (s.phase !== 'stopping' && s.phase !== 'stopped') return head ? { head, red: false } : null;
  // Past the time the green "can unplug" line goes (`late`): only the red line says what to do now.
  if (late) return { ...(head ? { head } : {}), time: said(t('quiet.short.late', { by })), red: true, late: true };
  return { ...(head ? { head } : {}), time: said(t('quiet.short.stopped', { by })), red: b.by - now.getTime() < HOUR, late: false };
}

/** Core keeps a turned-back short break's reason this long. */
const TURNED_BACK_KEPT = 30 * 60_000;

/**
 * Why a short break did not begin, for half an hour: on idle (nothing was stopped), back in the ordinary wait it was
 * chosen from, or while its own pause is being resumed.
 */
export function turnedBackLine(s: QuietStatus, now: Date, t: T, lang: string): Said | null {
  const tb = s.turnedBack;
  if (!tb || now.getTime() - tb.at > TURNED_BACK_KEPT) return null;
  // One turned back to the ordinary wait is said only in that wait: once it is cancelled the cancel is the last word.
  if (!((s.phase === 'waiting' && tb.fromWait) || (!tb.fromWait && (s.phase === 'idle' || (s.phase === 'starting' && s.cancelled))))) return null;
  const n = { name: NAME };
  const why =
    tb.code === 'time_changed' && typeof tb.by === 'number'
      ? t('quiet.short.why.time_changed', { by: byText(tb.by, now, t, lang) })
      : (tb.code === 'unknown' || tb.code === 'settling' || tb.code === 'mending') && tb.name
        ? t(`quiet.short.why.${tb.code}`, n)
        : ['tight', 'unreadable', 'busy', 'site'].includes(tb.code)
          ? t(`quiet.short.why.${tb.code}`)
          : t('quiet.short.why.other');
  // The owner had paused the downloads before the press: nothing resumes them, and the card must not say they carry on.
  const text = t(tb.fromWait ? 'quiet.short.turnedBackWait' : tb.wasPaused ? 'quiet.short.turnedBackPaused' : 'quiet.short.turnedBack', { why });
  return said(text, text.includes(NAME) ? tb.name : undefined);
}

/**
 * Whether a cancel shows its own "cancelling" line: not for a short break that was turned back to running, whose own line
 * already says nothing was stopped (once is enough). One turned back to the ordinary wait and then cancelled: the cancel's.
 */
export const cancellingLine = (s: QuietStatus, now: Date): boolean => !(s.phase === 'starting' && s.cancelled && s.turnedBack && !s.turnedBack.fromWait && now.getTime() - s.turnedBack.at <= TURNED_BACK_KEPT);

/**
 * The colour of the card on Home: green once the disks may be unplugged, red while the engines did not stop or did not
 * start again, and in a short break's last hour and past its time (also where it would be green), amber for every wait
 * in between.
 */
export function toneOf(s: QuietStatus, now: Date): 'green' | 'red' | 'amber' {
  const b = shortBreak(s);
  if (b && typeof b.by === 'number' && !s.cancelled && ['stopping', 'stopped', 'starting'].includes(s.phase)) {
    if (isLate(s, b.by, now) || (s.phase !== 'starting' && b.by - now.getTime() < HOUR)) return 'red';
  }
  if (s.phase === 'stopped' && !s.notEjected?.length && s.ejected?.length) return 'green';
  if ((s.phase === 'stopping' && s.error) || (s.phase === 'starting' && s.blocked === 'engines_error')) return 'red';
  return 'amber';
}

/**
 * How often a place asks Core about "Stop everything" (`useQuietAll`), by the phase it last read: every 5 s while
 * the engines are stopped or started, 15 s through the rest of a stop. Home asks every 30 s while nothing is
 * under way (or nothing is known yet), as it did before its card: each idle answer reads qBittorrent's torrent
 * list, and Home is the page left open on a phone. Settings keeps 15 s.
 */
export function quietEvery(phase: QuietStatus['phase'] | undefined, home: boolean): number {
  if (phase === 'stopping' || phase === 'starting') return 5_000;
  if (home && (phase === undefined || phase === 'idle')) return 30_000;
  return 15_000;
}
