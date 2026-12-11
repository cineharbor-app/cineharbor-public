import { useEffect, useRef, useState } from 'react';
import { api, type Kind, type OcrStatus } from './api.ts';
import { readingCard, readingLive } from './subocr.ts';

/**
 * How often a window that follows a reading or a translation asks Core: every 4 seconds while the page is seen (the bar
 * and the percent move as they do: 30 November 2026, "Translating…" stood with no percent until the window was opened
 * again), every 15 seconds while it is hidden.
 */
export const pollGap = () => (typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 15_000 : 4_000);

/**
 * How a reading of a title's built-in English picture subtitles stands, from Core's record (`GET …/ocr`): read when the
 * window or the page opens (so a reopened window shows the same card at once), then every 10 seconds while a reading or
 * the translation it asked runs (after a tap, first at 2 and 6 seconds). `now` moves every 15 seconds for "running for".
 */
export function useReading(kind: Kind, id: number) {
  const [status, setStatus] = useState<OcrStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const quick = useRef<number[]>([]);
  const refresh = () =>
    api.ocrStatus(kind, id).then(
      (s) => {
        setStatus(s);
        setNow(Date.now());
        return s;
      },
      () => null,
    );
  useEffect(() => {
    setStatus(null);
    void refresh();
  }, [kind, id]);
  const running = readingLive(status) || (status?.state === 'handed' && status.step === 'translate');
  useEffect(() => {
    if (!running) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (!stopped) timer = setTimeout(() => void refresh().finally(next), quick.current.shift() ?? pollGap());
    };
    next();
    // Seen again (the phone unlocked, the tab chosen): asked at once.
    const seen = () => document.visibilityState === 'visible' && void refresh();
    document.addEventListener('visibilitychange', seen);
    const clock = setInterval(() => setNow(Date.now()), 15_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(clock);
      document.removeEventListener('visibilitychange', seen);
    };
  }, [running, kind, id]);
  /** A tap asked for a reading: looked at again at 2 and 6 seconds. */
  const started = async () => {
    quick.current = [2_000, 4_000];
    await refresh();
  };
  return { status, now, running, refresh, started };
}

/** The card's model with the page's own way of writing times (web/src/subocr.ts). */
export function cardOf(status: OcrStatus | null, now: number, t: (k: string, v?: Record<string, unknown>) => string, lang: string) {
  const time = (ms: number) => new Date(ms).toLocaleTimeString(lang === 'he' ? 'he-IL' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
  const dur = (ms: number) => {
    const m = Math.round(ms / 60_000);
    if (m < 1) return t('subs.ocr.card.lessThanMinute');
    return m < 60 ? t('subs.ocr.card.minutes', { n: m }) : t('subs.ocr.card.hours', { h: Math.floor(m / 60), m: m % 60 });
  };
  return readingCard(status, now, { time, dur });
}
