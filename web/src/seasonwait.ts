/**
 * The words of a season's OK that waits for the download program (core/src/engines/seasonwait.ts): which episode is
 * downloading and for how long, or the program's own work; then how it ended. Plain functions, so tests read them.
 */
export type SeasonWaitView = {
  season: number;
  at: number;
  phase: 'waiting' | 'trying' | 'ended';
  until: number;
  files: number;
  bring: number;
  downloads: { season: number | null; number: number | null; minutesLeft: number | null; progress: number | null; state: 'downloading' | 'adding' | 'stuck' }[];
  engine: boolean;
  blocked: string | null;
  end: 'started' | 'changed' | 'expired' | 'cancelled' | 'failed' | null;
  why: string | null;
  endedAt: number | null;
};
type T = (key: string, vars?: Record<string, unknown>) => string;
const K = 'place.season.wait.';

/** The episodes' numbers, isolated (a Hebrew line keeps them in place). */
const epsOf = (v: SeasonWaitView) => `⁦${[...new Set(v.downloads.map((d) => d.number).filter((n) => n != null))].join(', ')}⁩`;

/** How long is left: the latest of the downloads (all of them must end); else how much is in; else not known. */
export function leftWords(v: SeasonWaitView, t: T): string {
  const ds = v.downloads;
  if (ds.length && ds.every((d) => d.minutesLeft != null)) {
    const m = Math.max(...ds.map((d) => d.minutesLeft!));
    return m <= 1 ? t(`${K}leftSoon`) : t(`${K}leftMinutes`, { n: m });
  }
  const p = ds.find((d) => d.progress != null)?.progress;
  return p != null ? t(`${K}leftPercent`, { n: `⁦${Math.round(p * 100)}%⁩` }) : t(`${K}leftUnknown`);
}

/** What the engine is at work on, as the answer to the OK says it (approved words, Dec 5): what, and until when. */
export function busyWords(v: SeasonWaitView, t: T): string {
  if (!v.downloads.length) return t(`${K}engineNow`);
  return t(v.downloads.length > 1 ? `${K}downloadingMany` : `${K}downloadingOne`, { eps: epsOf(v), left: leftWords(v, t) });
}
/** The toast right after the OK: what it waits for, and that nothing more is needed. */
export const waitToast = (v: SeasonWaitView, t: T) => `${busyWords(v, t)} ${t(`${K}toastThen`)}`;

/** The season's line: its sentence, a second calmer one, its tone, and whether "Do not wait" is offered. */
export function waitLines(v: SeasonWaitView, t: T, time: (ms: number) => string): { text: string; note?: string; tone: 'wait' | 'calm' | 'bad'; cancel: boolean } | null {
  const n = v.files + v.bring;
  if (v.phase === 'trying') return { text: t(`${K}starting`), tone: 'calm', cancel: false };
  if (v.phase === 'waiting') {
    const ds = v.downloads;
    const text = !ds.length
      ? t(`${K}waitingEngine`, { n })
      : ds.some((d) => d.state === 'stuck')
        ? t(`${K}waitingStuck`, { eps: epsOf(v), n })
        : ds.every((d) => d.state === 'adding')
          ? t(`${K}waitingAdding`, { eps: epsOf(v), n })
          : t(`${K}waitingDownload`, { eps: epsOf(v), left: leftWords(v, t), n });
    const also = v.blocked === 'viewing_now' ? ` ${t(`${K}alsoWatching`)}` : v.blocked ? ` ${t(`${K}alsoBusy`)}` : '';
    return { text, note: `${t(`${K}note`, { time: `⁦${time(v.until)}⁩` })}${also}`, tone: 'wait', cancel: true };
  }
  const h = Math.round((v.until - v.at) / 3_600_000);
  switch (v.end) {
    case 'cancelled':
      return { text: t(`${K}cancelled`), tone: 'calm', cancel: false };
    case 'changed':
      return { text: t(`${K}changed`), tone: 'bad', cancel: false };
    case 'expired':
      return { text: t(v.why === 'downloading' && v.downloads.length ? `${K}expiredDownloading` : v.why === 'viewing_now' ? `${K}expiredWatching` : v.why === 'engine' ? `${K}expiredEngine` : `${K}expiredBusy`, { h, eps: epsOf(v) }), tone: 'bad', cancel: false };
    case 'failed':
      return { text: t(`${K}failed`), tone: 'bad', cancel: false };
    default:
      return null;
  }
}
