import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { phoneSoundBridge, sendAppLog } from '../app/androidApp.ts';

/** Core's word on sound on the phone for one play (core/src/tv/phonesound.ts `viewFor`). */
export interface PhoneSoundView {
  state: 'off' | 'starting' | 'in_sync' | 'drifting' | 'stopping';
  id?: string;
  gapMs?: number | null;
  tvMuted?: boolean | null;
  /** The phone's own player, as it says on each look: still loading, playing, paused, or failing (it tries again). */
  phone?: 'loading' | 'playing' | 'paused' | 'error';
  /** Plex refused to make the sound: while the phone fails on it, or the reason the phone gave up (`ended: 'phone_failed'`). */
  trouble?: 'plex_refused';
  /** Off a moment ago for a reason the owner should hear (the phone's own end). `no_headphones`: only an app 1.8.1 or older. */
  ended?: string;
}

const ENDED = ['phone_failed', 'no_headphones', 'other_sound', 'phone_lost_home', 'no_source'];

/** The record this phone turned on (another phone looking at the same page must not start playing it). */
const MINE = 'cineharbor.phoneSound';
const mine = () => {
  try {
    return localStorage.getItem(MINE);
  } catch {
    return null;
  }
};
const setMine = (id: string | null) => {
  try {
    if (id) localStorage.setItem(MINE, id);
    else localStorage.removeItem(MINE);
  } catch {
    /* only a convenience */
  }
};

/**
 * "Sound on the phone" in the mini player's controls: the picture stays on the TV, the sound plays on this phone (its
 * headphones when connected, otherwise its speaker). Shown only inside the Android app that has its player, and only for a play whose way carries it (Core
 * says `phoneSound` for such a play). Core keeps the record and mutes the TV; the app plays and keeps in step.
 */
export default function PhoneSound({ player, ratingKey, view, tv, disabled }: { player: string; ratingKey: string; view: PhoneSoundView; tv?: 'playing' | 'paused' | 'buffering'; disabled?: boolean }) {
  const { t } = useTranslation();
  const app = phoneSoundBridge();
  // Shown at once on a tap, until Core's next look says the same or otherwise.
  const [want, setWant] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setWant(null), [view.state, view.id]);
  // The phone's sound ended by itself or fails: the app's log goes to Core now, so the next report carries its lines.
  const trouble = !!view.ended || view.phone === 'error' || !!view.trouble;
  useEffect(() => {
    if (trouble) sendAppLog();
  }, [trouble]);
  // This phone turned it on and the app lost its player (the app was updated or closed by Android): it plays again.
  useEffect(() => {
    if (!app || !view.id || view.state === 'off' || view.state === 'stopping') return;
    if (mine() === view.id && app.phoneSoundId?.() !== view.id) app.phoneSoundStart(view.id);
  }, [app, view.id, view.state]);
  if (!app) return null;

  const on = want ?? (view.state !== 'off' && view.state !== 'stopping');
  const elsewhere = view.state !== 'off' && view.state !== 'stopping' && !!view.id && mine() !== view.id;
  const turnOn = async () => {
    setBusy(true);
    setErr(null);
    setWant(true);
    try {
      const r = await fetch('/api/phone-sound/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ player, ratingKey }), signal: AbortSignal.timeout(15_000) });
      const body = (await r.json().catch(() => ({}))) as { ok?: boolean; id?: string; error?: string };
      if (!r.ok || !body.id) {
        setWant(null);
        setErr(t(`phoneSound.err.${body.error ?? 'generic'}`, { defaultValue: t('phoneSound.err.generic') }));
        return;
      }
      setMine(body.id);
      app.phoneSoundStart(body.id);
    } catch {
      setWant(null);
      setErr(t('phoneSound.err.generic'));
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    setErr(null);
    setWant(false);
    // The phone stops at once; Core then puts the TV's sound back.
    app.phoneSoundStop();
    setMine(null);
    try {
      if (view.id) await fetch(`/api/phone-sound/${view.id}/stop`, { method: 'POST', signal: AbortSignal.timeout(15_000) });
    } catch {
      // Core ends the record by itself within a minute of the phone's last look.
    } finally {
      setBusy(false);
    }
  };
  // What is true now, said plainly: the latest state wins. Plex's refusal is said only while the phone fails on it
  // (Core says the same; the page checks too): once the phone loads again, is ready or plays, that is said instead,
  // and after the end, the end's own reason (Nov 23: a refusal the retry cured was said over another end).
  const refusedNow = view.trouble === 'plex_refused' && view.state === 'starting' && (view.phone === 'error' || view.phone === undefined);
  const ended = view.state === 'off' && !want && view.ended && ENDED.includes(view.ended) ? (view.ended === 'phone_failed' && view.trouble === 'plex_refused' ? 'plex_refused' : view.ended) : null;
  const line =
    view.state === 'off' && want
      ? t('phoneSound.starting')
      : ended
        ? t(`phoneSound.ended.${ended}`)
        : refusedNow
          ? t('phoneSound.plexRefused')
          : view.state === 'starting' && view.phone === 'error'
            ? t('phoneSound.phoneError')
            : view.state === 'starting' && view.phone === 'loading'
              ? t('phoneSound.loading')
              : // Paused with the picture (from the headphones, the phone, the page or the TV): not "plays here". The TV's
                // own state decides, never the phone's player alone: that one also reads "paused" while it reopens after a
                // jump, waits for the picture, or gets its head start after play, and all that time the picture plays.
                (view.state === 'in_sync' || view.state === 'drifting') && tv === 'paused'
                ? t('phoneSound.paused')
                : t(`phoneSound.${view.state}`);
  const gap = view.state !== 'off' && typeof view.gapMs === 'number' ? t('phoneSound.gap', { ms: Math.abs(view.gapMs), dir: t(view.gapMs >= 0 ? 'phoneSound.ahead' : 'phoneSound.behind') }) : null;

  return (
    <div data-phone-sound className="border-line rounded-xl border p-3 text-sm">
      <label className="flex items-center justify-between gap-3">
        <span className="font-medium">📱 {t('phoneSound.title')}</span>
        <input type="checkbox" role="switch" className="accent-accent h-5 w-5" checked={on} disabled={disabled || busy || view.state === 'stopping'} onChange={(e) => void (e.target.checked ? turnOn() : turnOff())} aria-label={t('phoneSound.title')} />
      </label>
      <p className="text-muted mt-1">{elsewhere ? t('phoneSound.otherPhone') : line}</p>
      {gap && !elsewhere && (
        <p className="text-muted mt-1 text-xs tabular-nums" dir="auto">
          {gap}
        </p>
      )}
      {view.state === 'drifting' && !elsewhere && app.phoneSoundResync && (
        <button className="border-line mt-2 rounded-lg border px-3 py-1.5" disabled={disabled} onClick={() => app.phoneSoundResync?.()}>
          {t('phoneSound.resync')}
        </button>
      )}
      {view.state !== 'off' && view.state !== 'stopping' && view.tvMuted === null && <p className="mt-1 text-amber-300">{t('phoneSound.tvNotMuted')}</p>}
      {err && <p className="mt-1 text-amber-300">{err}</p>}
    </div>
  );
}
