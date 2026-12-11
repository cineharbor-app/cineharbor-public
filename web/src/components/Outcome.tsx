import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { OUTCOME_SHOWN_MS, outcomeShown, type Dismissed } from '../outcomes.ts';
import { showToast } from './Toast.tsx';

/**
 * Core's list of dismissed outcomes (GET /api/outcomes), one for the whole page: read when a card that shows such a
 * line opens, and again each minute while one is shown, so a line dismissed on another device goes here too, and a
 * line that turns a day old goes without a reload.
 */
const shared: { dismissed: Dismissed | null; skew: number; shownMs: number; readAt: number; reading: boolean } = { dismissed: null, skew: 0, shownMs: OUTCOME_SHOWN_MS, readAt: 0, reading: false };
const subs = new Set<() => void>();
const tell = () => subs.forEach((f) => f());

function read() {
  if (shared.reading) return;
  shared.reading = true;
  fetch('/api/outcomes')
    .then((r) => (r.ok ? (r.json() as Promise<{ now?: number; shownMs?: number; dismissed?: Dismissed }>) : null))
    .then((b) => {
      if (!b || !b.dismissed || typeof b.dismissed !== 'object') return;
      shared.dismissed = b.dismissed;
      if (typeof b.now === 'number') shared.skew = Date.now() - b.now;
      if (typeof b.shownMs === 'number' && b.shownMs > 0) shared.shownMs = b.shownMs;
      shared.readAt = Date.now();
    })
    // No answer: the lines stay as they are (their age still counts), and the next minute asks again.
    .catch(() => {})
    .finally(() => {
      shared.reading = false;
      tell();
    });
}

/** `shown(id, at)`: whether a card shows that outcome; `dismiss(id, at)`: the owner's "Hide this". */
export function useOutcomes() {
  const [, redraw] = useState(0);
  useEffect(() => {
    const f = () => redraw((x) => x + 1);
    subs.add(f);
    if (Date.now() - shared.readAt > 30_000) read();
    const timer = setInterval(() => {
      if (Date.now() - shared.readAt > 50_000) read();
      f();
    }, 60_000);
    return () => {
      subs.delete(f);
      clearInterval(timer);
    };
  }, []);
  const now = Date.now() - shared.skew;
  return {
    /** The time now by Core's clock (as far as this page knows it). */
    now,
    shown: (id: string, at: number | null | undefined) => outcomeShown(id, at, now, shared.dismissed, shared.shownMs),
    dismiss: (id: string, at: number) => {
      // Gone at once on this page; Core keeps it for the other devices and after a restart.
      shared.dismissed = { ...(shared.dismissed ?? {}), [id]: Math.max(at, shared.dismissed?.[id] ?? 0) };
      tell();
      return fetch('/api/outcomes/dismiss', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, at }) })
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
        })
        .catch(() => {
          // Not kept: the line comes back with Core's list, and the owner is told why.
          if (shared.dismissed?.[id] === at) {
            const { [id]: _gone, ...rest } = shared.dismissed;
            shared.dismissed = rest;
          }
          tell();
          read();
          return 'failed' as const;
        });
    },
  };
}

/** The small "×" at the end of a past outcome's line. */
export function DismissButton({ onDismiss, what }: { onDismiss: () => Promise<unknown>; what?: string }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-outcome-dismiss={what ?? ''}
      aria-label={t('outcome.dismiss')}
      title={t('outcome.dismiss')}
      className="text-muted -my-1 inline-flex h-6 w-6 shrink-0 hover:text-white items-center justify-center rounded-md text-base leading-none"
      onClick={() =>
        void onDismiss().then((r) => {
          if (r === 'failed') showToast(t('outcome.dismissFailed'), { error: true });
        })
      }
    >
      {/* Drawn, not a letter: the line's own words stay its whole text (read aloud, copied, checked by the tests). */}
      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none" />
      </svg>
    </button>
  );
}
