import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** A title as "Watch in Plex" finds it: by its Plex key ("Recently watched"), or by its details. */
export type PlexQ = { kind: 'movie' | 'episode'; key?: string; imdb?: string | null; tmdb?: number | string | null; tvdb?: number | string | null; season?: number; episode?: number; title?: string; year?: number };

const android = () => /Android/i.test(navigator.userAgent);
export const apple = () => /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent);
const ios = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Infuse (iPhone, iPad, Apple TV, Mac) opens the item from its own Plex library by TMDB id; null where it does not apply. */
export const infuseLink = (q: PlexQ): string | null =>
  apple() && q.tmdb ? (q.kind === 'movie' ? `infuse://movie/${q.tmdb}` : `infuse://series/${q.tmdb}-${q.season ?? 1}-${q.episode ?? 1}`) : null;

/**
 * "Watch in Plex" (it was PlexButton's): on a phone/tablet opens the installed Plex app on this movie/episode (falls
 * back to Plex Web if the app does not open); on a computer opens Plex Web. `lines`: what is said under the watch
 * button afterwards (the Plex Web link on a phone, not in Plex yet, Plex busy scanning, an error).
 */
export function usePlexOpen(q: PlexQ): { busy: boolean; open: () => Promise<void>; lines: ReactNode } {
  const { t } = useTranslation();
  const [state, setState] = useState<'idle' | 'busy' | 'missing' | 'scanning' | 'error' | 'plexStarting' | 'plexNotRunning' | 'plexHeld'>('idle');
  const [web, setWeb] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ title: string; progress: number } | null>(null);
  const open = async () => {
    setState('busy');
    const p = new URLSearchParams({ kind: q.kind });
    if (q.key) p.set('key', q.key);
    if (q.imdb) p.set('imdb', String(q.imdb));
    if (q.tmdb) p.set('tmdb', String(q.tmdb));
    if (q.tvdb) p.set('tvdb', String(q.tvdb));
    if (q.title) p.set('title', q.title);
    if (q.year) p.set('year', String(q.year));
    if (q.season != null) p.set('season', String(q.season));
    if (q.episode != null) p.set('episode', String(q.episode));
    const res = await fetch(`/api/plex/link?${p}`).catch(() => null);
    if (!res?.ok) {
      // No answer at all (Core restarting, no connection) is an error too: the button must come back.
      const b = ((res ? await res.json().catch(() => ({})) : {}) ?? {}) as { error?: string; starting?: boolean; held?: boolean; scanning?: boolean; busy?: { title: string; progress: number } | null };
      setBusy(b.busy ?? null);
      // Plex not running on the Mac: said as such, with what happens next (CineHarbor starts it, or it was stopped on purpose).
      if (b.error === 'plex_not_running') return setState(b.held ? 'plexHeld' : b.starting ? 'plexStarting' : 'plexNotRunning');
      setState(res?.status === 404 ? (b.scanning ? 'scanning' : 'missing') : 'error');
      return;
    }
    const link = (await res.json().catch(() => null)) as { app: string; android: string; web: string } | null;
    if (!link) {
      setState('error'); // the answer was cut on the way
      return;
    }
    setState('idle');
    setWeb(link.web);
    if (android()) {
      // Chrome opens the app on this item, or Plex Web when the app is missing.
      window.location.href = link.android;
      return;
    }
    if (!ios()) {
      window.open(link.web, '_blank', 'noopener');
      return;
    }
    // iOS: Safari first asks "Open in Plex?" — no automatic fallback (it would fire while that question
    // is on screen); the "Open in Plex Web" link under the button covers a missing app.
    window.location.href = link.app;
  };
  const lines = (
    <>
      {web && (android() || ios()) && (
        <a className="text-muted basis-full text-xs underline" href={web} target="_blank" rel="noreferrer">
          {t('plex.web')}
        </a>
      )}
      {state === 'missing' && <span className="text-muted basis-full text-xs">{t('plex.notYet')}</span>}
      {state === 'scanning' && (
        <span className="basis-full text-xs text-amber-300">
          {busy ? (busy.progress >= 0 && busy.progress <= 100 ? t('plex.busy', { progress: busy.progress }) : t('plex.busyNoProgress')) : t('plex.scanning')}
        </span>
      )}
      {state === 'error' && <span className="basis-full text-xs text-red-400">{t('plex.linkError')}</span>}
      {(state === 'plexStarting' || state === 'plexNotRunning' || state === 'plexHeld') && <span className="basis-full text-xs text-amber-300">{t(`plex.${state}`)}</span>}
    </>
  );
  return { busy: state === 'busy', open, lines };
}
