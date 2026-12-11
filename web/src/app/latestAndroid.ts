import { useEffect, useState } from 'react';

/** Core's answer of GET /api/app/android (core/src/routes/app.ts). */
export interface LatestAndroid {
  available: boolean;
  version?: string;
  versionCode?: number;
  url?: string;
  notes?: string;
  /** The Core version that answered. */
  core?: string;
  /** Core started less than half an hour ago (a release that installed itself): the new app may still be on its way. */
  checkAgainSoon?: boolean;
}

/**
 * When the page asks again (pure, so it can be tested on its own). After a Mac update the card said 1.8.1 was the
 * latest while 1.8.2 was out: the release publishes the Mac's version first and the app after it, and the page kept
 * its answer ten minutes. So:
 *  - an answer from a Core that just started, or from a Core of another version than the answer before (Core updated
 *    while the page stayed open), is asked again in two minutes, fresh;
 *  - after no answer, in 15 seconds (the card fills in when home is back);
 *  - otherwise in ten minutes;
 *  - and whenever the page becomes visible again (the phone woke, the app came back), at once and fresh, unless the
 *    last ask was a moment ago.
 */
export const LATEST = { everyMs: 10 * 60_000, soonMs: 2 * 60_000, retryMs: 15_000, againMs: 20_000 };
export function nextAsk(o: { answer: LatestAndroid | null; failed: boolean; coreBefore: string | null }): { inMs: number; fresh: boolean } {
  if (o.failed || !o.answer) return { inMs: LATEST.retryMs, fresh: false };
  const coreChanged = !!o.coreBefore && !!o.answer.core && o.answer.core !== o.coreBefore;
  if (coreChanged || o.answer.checkAgainSoon) return { inMs: LATEST.soonMs, fresh: true };
  return { inMs: LATEST.everyMs, fresh: false };
}
export const askOnShow = (lastAskAt: number, now: number) => now - lastAskAt >= LATEST.againMs;

/**
 * The newest Android app, for Settings → Android app and the update banner: one read at a time, asked again as
 * `nextAsk` says and when the page is shown again. Keeps the last answer when a read fails (`error` says so).
 */
export function useLatestAndroid(enabled = true): { data: LatestAndroid | null; error: unknown } {
  const [data, setData] = useState<LatestAndroid | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let out = false;
    let lastAskAt = 0;
    let core: string | null = null;
    const later = (inMs: number, fresh: boolean) => {
      clearTimeout(timer);
      timer = setTimeout(() => ask(fresh), inMs);
    };
    const ask = (fresh: boolean) => {
      if (out) return;
      out = true;
      lastAskAt = Date.now();
      fetch(`/api/app/android${fresh ? '?fresh=1' : ''}`)
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json() as Promise<LatestAndroid>;
        })
        .then(
          (d) => {
            if (!alive) return;
            const next = nextAsk({ answer: d, failed: false, coreBefore: core });
            if (d.core) core = d.core;
            setData(d);
            setError(null);
            later(next.inMs, next.fresh);
          },
          (e) => {
            if (!alive) return;
            setError(e);
            const next = nextAsk({ answer: null, failed: true, coreBefore: core });
            later(next.inMs, next.fresh);
          },
        )
        .finally(() => {
          out = false;
        });
    };
    const shown = () => {
      if (document.visibilityState !== 'hidden' && askOnShow(lastAskAt, Date.now())) ask(true);
    };
    ask(false);
    document.addEventListener('visibilitychange', shown);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [enabled]);
  return { data, error };
}
