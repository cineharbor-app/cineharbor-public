import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import WatchButton from '../components/WatchButton.tsx';
import { useNowPlaying } from '../nowplaying.ts';
import { askConfirm } from '../components/ConfirmDialog.tsx';
import StaleNote from '../components/StaleNote.tsx';
import { answerFits, staleOfHeaders } from '../stale.ts';
import { readable } from '../api.ts';

/** One title of Recently watched (`GET /api/plex/history`). Kept on disk across a restart: a change here changes its shape (core/src/engines/keptshape.ts). */
interface Watched { key: string; at: string; kind: 'movie' | 'episode'; title: string; episode: string | null; device: string | null; progress: number | null; finished: boolean; offsetMs?: number | null; playingOn: string | null; href: string | null; thumb: string | null }

/** Everything opened in Plex, newest first: finished, half-watched or just opened. */
export default function WatchedPage() {
  const { t, i18n } = useTranslation();
  // What plays now (the mini player's look): a card's "Playing now on <TV>" opens that TV's controls.
  const nowPlaying = useNowPlaying();
  // A failed read is not an empty history: it throws, and the page says so (the last good list stays).
  const { data: got, error, reload } = usePoll(
    () =>
      // (An answer from before CineHarbor restarted that this page cannot read is no answer: api.ts, `readable`.)
      readable(
        () =>
          fetch('/api/plex/history').then(async (r) => {
            if (!r.ok) throw new Error(String(r.status));
            return { list: (await r.json()) as Watched[], noPlex: r.headers.get('x-plex-connected') === 'no', ...staleOfHeaders(r.headers) };
          }),
        answerFits.watched,
      ),
    60_000,
  );
  const data = got?.list ?? null;
  const hide = async (body: { key?: string; all?: boolean }) => {
    if (!(await askConfirm(t(body.all ? 'watched.clearConfirm' : 'watched.removeConfirm'), { danger: true }))) return;
    await fetch('/api/plex/history/hide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
    reload();
  };
  const rtf = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
  const ago = (iso: string) => {
    const m = Math.round((Date.parse(iso) - Date.now()) / 60_000);
    // Hebrew dual forms come out as "לפני שעתיים (2)": the number in brackets is redundant.
    const f = (n: number, u: Intl.RelativeTimeFormatUnit) => rtf.format(n, u).replace(/ \(\d+\)$/, '');
    if (m > -60) return f(m, 'minute');
    if (m > -60 * 24) return f(Math.round(m / 60), 'hour');
    return f(Math.round(m / 1440), 'day');
  };
  return (
    <section>
      <div className="mb-1 flex items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold">{t('nav.watched')}</h1>
        {/* The list Core knew a moment ago, while it asks Plex again: beside the heading, so no row moves for it. */}
        <StaleNote of={error ? null : got} className="ms-auto text-end" />
        {!!data?.length && (
          <button className="text-muted text-xs underline" onClick={() => hide({ all: true })}>
            {t('watched.clearAll')}
          </button>
        )}
      </div>
      <p className="text-muted mb-5 text-xs">{t('watched.note')}</p>
      {!got && !error && (
        // Loading: grey cards where the list will be, not a blank page.
        <ul className="space-y-2" aria-label={t('common.loading')}>
          {[0, 1, 2].map((n) => (
            <li key={n} className="bg-panel border-line flex animate-pulse items-center gap-3 rounded-xl border p-2">
              <div className="bg-line h-20 w-14 shrink-0 rounded" />
              <div className="flex-1 space-y-2">
                <div className="bg-line h-3 w-2/3 rounded" />
                <div className="bg-line h-3 w-1/3 rounded" />
              </div>
            </li>
          ))}
        </ul>
      )}
      {!got && !!error && (
        <div className="border-line space-y-3 rounded-xl border border-dashed p-6 text-center">
          <p className="text-red-300">{t('watched.failed')}</p>
          <button className="border-line rounded-lg border px-4 py-1.5 text-sm" onClick={reload}>
            {t('page.tryNow')}
          </button>
        </div>
      )}
      {got?.noPlex && (
        <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">
          <p>{t('watched.noPlex')}</p>
          <Link to="/settings" className="text-accent mt-2 inline-block underline">
            {t('watched.connectPlex')}
          </Link>
        </div>
      )}
      {got && !got.noPlex && !got.list.length && <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">{t('watched.empty')}</div>}
      <ul className="space-y-2">
        {(data ?? []).map((w, n) => {
          const body = (
            <>
              {w.thumb ? (
                // A poster that does not load (Plex not running) shows the grey card, not a broken picture.
                <img src={w.thumb} alt="" loading="lazy" className="bg-line h-20 w-14 shrink-0 rounded object-cover" onError={(e) => e.currentTarget.removeAttribute('src')} />
              ) : (
                <div className="bg-line h-20 w-14 shrink-0 rounded" />
              )}
              <div className="min-w-0 flex-1 space-y-0.5 pe-6">
                {/* Two lines, not an ellipsis: in Hebrew an English title would lose its beginning. */}
                <div className="line-clamp-2 font-medium break-words">
                  <bdi>{w.title}</bdi>
                </div>
                {w.episode && (
                  // The code (S05E09) never cut; the title after it cut at its own end (an English title in
                  // Hebrew would otherwise lose its beginning, code and all).
                  <div className="text-muted flex min-w-0 gap-1 text-xs">
                    <bdi dir="ltr" className="shrink-0">{w.episode.split(' · ')[0]}</bdi>
                    {w.episode.includes(' · ') && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="min-w-0 truncate" dir="auto">
                          {w.episode.split(' · ').slice(1).join(' · ')}
                        </span>
                      </>
                    )}
                  </div>
                )}
                <div className="text-muted text-xs">
                  {ago(w.at)}
                  {w.device ? (
                    <>
                      {' · '}
                      <bdi>{w.device}</bdi>
                    </>
                  ) : null}
                </div>
                <div className="flex items-center gap-2 text-xs">
                  {w.playingOn ? (
                    <span className="font-medium text-green-400">▶ {t('watched.playingOn', { device: w.playingOn })}</span>
                  ) : w.finished ? (
                    <span className="text-green-400">✓ {t('watched.finished')}</span>
                  ) : w.progress != null ? (
                    <>
                      <div className="bg-bg h-1.5 w-24 overflow-hidden rounded-full">
                        <div className="bg-accent h-full" style={{ width: `${Math.max(3, w.progress)}%` }} />
                      </div>
                      <span className="text-muted">{t('watched.inProgress', { p: w.progress })}</span>
                    </>
                  ) : (
                    <span className="text-muted">{t('watched.opened')}</span>
                  )}
                </div>
              </div>
            </>
          );
          return (
            <li key={`${w.at}-${n}`} className="bg-panel border-line relative rounded-xl border p-2 hover:border-white/30">
              <button
                className="text-muted absolute end-2 top-2 z-10 rounded px-1.5 text-sm hover:text-white"
                title={t('watched.remove')}
                aria-label={t('watched.remove')}
                onClick={() => hide({ key: w.key })}
              >
                ✕
              </button>
              {w.href ? (
                <Link to={w.href} className="flex items-center gap-3">
                  {body}
                </Link>
              ) : (
                <div className="flex items-center gap-3">{body}</div>
              )}
              {/* One watch button: this exact episode/movie, from where it was stopped; the sheet holds every place. A title
                  that plays now opens its TV's controls instead (never a new play from the top). */}
              <div className="mt-2 flex flex-wrap items-center gap-2 sm:ps-[4.25rem]">
                <WatchButton
                  from="recentlyWatched"
                  q={{ kind: w.kind, key: w.key }}
                  offsetMs={w.offsetMs ?? null}
                  playing={(() => {
                    // By the item, as the title's pages do by its page, never by a name: Plex names a player its own way and
                    // the strip the app's. Nothing in the strip plays it (a phone, a computer): the plain button, and the
                    // card's own line still says where Plex sees it playing.
                    const on = nowPlaying.find((x) => x.ratingKey === w.key);
                    return on ? { player: on.player, name: on.name } : null;
                  })()}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
