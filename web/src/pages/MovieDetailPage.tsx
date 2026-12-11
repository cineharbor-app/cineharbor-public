import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useHebrewContent } from '../content.tsx';
import { ApiError, api, failReason, formatBytes, type Release } from '../api.ts';
import { pausedRefusalKey } from '../paused.ts';
import { usePoll } from '../hooks.ts';
import { downloadsKnown } from '../pollflight.ts';
import { genreName } from '../genres.ts';
import Hero, { metaLine } from '../components/Hero.tsx';
import ReleasesPanel, { sameRelease } from '../components/ReleasesPanel.tsx';
import { downloadName, hnrQuestion } from '../components/QueueControls.tsx';
import { askConfirm } from '../components/ConfirmDialog.tsx';
import { showToast } from '../components/Toast.tsx';
import SubtitlesDialog from '../components/SubtitlesDialog.tsx';
import ReadingCard from '../components/ReadingCard.tsx';
import { cardOf, useReading } from '../useReading.ts';
import WatchButton, { usePlexPositions } from '../components/WatchButton.tsx';
import FlightButton from '../components/FlightButton.tsx';
import ShareButton from '../components/ShareButton.tsx';
import { useNowPlaying } from '../nowplaying.ts';
import { playingHere } from '../stopremove.ts';
import DiskPlacement from '../components/DiskPlacement.tsx';
import RemoveFromLibrary from '../components/RemoveFromLibrary.tsx';
import { siteUis } from '../sites/ui.ts';
import PageLoadState from '../components/PageLoadState.tsx';
import StaleNote from '../components/StaleNote.tsx';
import { languageList } from '../languages.ts';
import { factParts } from '../facts.ts';

/** The film's reading of its built-in English picture subtitles, as one small card under its buttons (Core's record). */
function ReadingLine({ id, hidden }: { id: number; hidden: boolean }) {
  const { t, i18n } = useTranslation();
  const reading = useReading('movie', id);
  // The window open: it has its own card, and this one is read again when it closes.
  const was = useRef(hidden);
  useEffect(() => {
    if (was.current && !hidden) void reading.refresh();
    was.current = hidden;
  }, [hidden]);
  const card = cardOf(reading.status, reading.now, t, i18n.language);
  if (!card || hidden) return null;
  return (
    <div className="w-full">
      <ReadingCard card={card} compact />
    </div>
  );
}

export default function MovieDetailPage() {
  const id = Number(useParams().id);
  const { t, i18n } = useTranslation();
  const he = useHebrewContent();
  const { data: m, error, reload, late } = usePoll(() => api.movie(id), 10_000, [id]);
  const [subs, setSubs] = useState(false);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  // Where Plex says it was stopped ("Continue from 41:15"), and whether it plays now on a TV (the mini player's look).
  // Asked with or without a file: a film Plex can play keeps its Watch button whatever the engine says of it (missing,
  // downloading, waiting for import, being moved).
  const positions = usePlexPositions(m ? { kind: 'movie', imdb: m.imdbId, tmdb: m.tmdbId, title: m.title, year: m.year } : null);
  const nowPlaying = useNowPlaying();
  if (!m) return <PageLoadState error={error} backTo="/movies" onRetry={reload} late={late} />;
  // Nothing that starts a download is offered while the downloads' part of this page is not known.
  const canDownload = downloadsKnown(m);

  const title = (he && m.titleHe) || m.title;
  const overview = (he ? m.overviewHe : m.overviewEn) || m.overviewEn || m.overview;
  /**
   * "Download this instead": the download it replaces is cancelled (not blocklisted: it was fine, just not the
   * one wanted), as on a show's page. Before, both ran to the end and neither could be cancelled here. Only
   * once the new one was really taken; a private site's download that still owes its sharing is asked about by name.
   */
  const dropOld = async (grabbed: Release, how: { pending: boolean }) => {
    if (how.pending || m.id == null) return reload();
    for (const q of m.queue) {
      if (sameRelease(q.release, grabbed.title)) continue;
      const item = { kind: 'movie' as const, queueId: q.id, libraryId: m.id, episodeId: null, title, subtitle: q.release };
      try {
        await api.removeFromQueue(item, false);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'hnr_risk')) showToast(t('detail.oldNotCancelled'));
        else if (await askConfirm(hnrQuestion(t, downloadName(item), err.info, i18n.language), { danger: true })) await api.removeFromQueue(item, false, true).catch(() => showToast(t('detail.oldNotCancelled')));
      }
    }
    reload();
  };
  const meta = metaLine([m.year, m.runtime ? t('detail.minutes', { n: m.runtime }) : null, m.certification, m.genres.map((g) => genreNameFromEnglish(g, i18n.language)).join(', ')]);
  const facts = factParts(m.facts, 'movie', i18n.language, (k, v) => t(k, v));

  return (
    <section className="max-w-5xl">
      <Hero note={<StaleNote of={m} />} backTo="/movies" backdrop={m.backdrop} poster={m.poster} title={title} meta={meta} facts={facts} rating={m.imdbRating} votes={m.imdbVotes} imdbUrl={m.imdbUrl}>
        {he && m.titleHe && m.titleHe !== m.title && <p className="text-muted -mt-2 text-sm">
            <bdi dir="ltr">{m.title}</bdi>
          </p>}
      </Hero>

      {(m.file || positions.movieInPlex) && (
        // A row with a gap: "Watch" and "Play on the phone" side by side never touch (6 Dec 2026, the owner's screen).
        <div className="mb-4 flex flex-wrap items-center gap-2">
          {(() => {
            const on = m.id != null ? playingHere(nowPlaying, 'movie', m.id) : null;
            return (
              <WatchButton
                from="moviePage"
                q={{ kind: 'movie', imdb: m.imdbId, tmdb: m.tmdbId, title: m.title, year: m.year }}
                offsetMs={positions.movie}
                positionKnown={positions.known}
                refreshPosition={async () => (await positions.refresh()).movie?.offsetMs ?? null}
                playing={on ? { player: on.player, name: on.name } : null}
                check
              />
            );
          })()}
          <FlightButton kind="movie" beside q={{ imdb: m.imdbId, tmdb: m.tmdbId, title: m.title, year: m.year }} />
        </div>
      )}
      {overview && (
        <p dir="auto" className="mb-8 max-w-3xl text-start leading-relaxed">
          {overview}
        </p>
      )}

      {/* The downloads' part of this page is not known right now: one quiet line, the rest stays. */}
      {m.notKnown?.includes('downloads') && !m.stale && <p className="text-muted mb-4 text-sm" data-not-known="downloads">{t('media.downloadsUnknown')}</p>}
      <div className="grid gap-6 lg:grid-cols-2 [&>*]:min-w-0">
        <div className="bg-panel border-line space-y-3 rounded-xl border p-4">
          {/* Named by what it shows: in Hebrew the old "הורד" read as "Downloaded" over a movie that was not. */}
          <h2 className="font-medium">{t(m.file ? 'detail.cardFile' : m.queue.length || !canDownload ? 'detail.cardDownloading' : 'detail.cardMissing')}</h2>
          {m.file ? (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
              <dt className="text-muted">{t('detail.quality')}</dt>
              <dd dir="ltr" className="text-start [overflow-wrap:anywhere]">{[m.file.quality, m.file.hdr].filter(Boolean).join(' · ')}</dd>
              <dt className="text-muted">{t('detail.size')}</dt>
              <dd dir="ltr" className="text-start">{formatBytes(m.file.size)}</dd>
              {m.file.audio && (
                <>
                  <dt className="text-muted">{t('detail.audio')}</dt>
                  <dd dir="ltr" className="text-start [overflow-wrap:anywhere]">{m.file.audio}</dd>
                </>
              )}
              {m.file.embeddedSubtitles && (
                <>
                  <dt className="text-muted">{t('detail.embeddedSubs')}</dt>
                  <dd className="text-start [overflow-wrap:anywhere]">
                    <EmbeddedLanguages value={m.file.embeddedSubtitles} />
                  </dd>
                </>
              )}
              <dt className="text-muted">{t('detail.file')}</dt>
              <dd dir="ltr" className="text-start text-xs break-all">{m.file.name}</dd>
            </dl>
          ) : null}
          {m.file && m.id != null && <DiskPlacement kind="movie" id={m.id} />}
          {m.file ? null : m.queue.length ? (
            m.queue.map((q) => (
              <div key={q.id} className="text-sm">
                <div className="mb-1 flex justify-between">
                  <span dir="ltr">{q.quality}</span>
                  <span className="text-muted">{t(`status.${q.status}`, { defaultValue: t('status.other') })}</span>
                </div>
                <div className="bg-line h-1.5 overflow-hidden rounded">
                  <div className="bg-accent h-full" style={{ width: `${Math.round(q.progress * 100)}%` }} />
                </div>
                <div className="text-muted mt-1 text-xs break-all" dir="ltr">{q.release}</div>
              </div>
            ))
          ) : !canDownload ? (
            // Whether it is downloading is not known right now: no "Not downloaded yet", and no button that starts a search.
            <p className="text-muted text-sm">{t('offline.unknownNow')}</p>
          ) : (
            <div className="space-y-2 text-sm">
              <p className="text-muted">{t('detail.notDownloaded')}</p>
              <button
                className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50"
                disabled={searched || searching}
                onClick={async () => {
                  // A failure is said, with the reason: before, the button just stayed as it was.
                  setSearching(true);
                  setSearchError(null);
                  try {
                    await api.searchNow({ kind: 'movie', movieId: m.id! });
                    setSearched(true);
                  } catch (e) {
                    // Paused downloads: trying again cannot work, so the line says who holds the pause.
                    setSearchError(e instanceof ApiError && e.code === 'downloads_paused' ? t(await pausedRefusalKey('failure.searchPaused')) : t('failure.searchNotStarted', { reason: failReason(t, e) }));
                  } finally {
                    setSearching(false);
                  }
                }}
              >
                {searched ? `✓ ${t('detail.searching')}` : searching ? '…' : t('detail.searchNow')}
              </button>
              {searchError && <p className="text-xs text-red-400">{searchError}</p>}
            </div>
          )}
          {m.file && (
            <button className="border-line rounded-lg border px-4 py-1.5 text-sm" onClick={() => setSubs(true)}>
              {t('detail.findSubtitles')}
            </button>
          )}
          {/* A reading of the built-in English subtitles (and the translation after it) runs: its card, small. */}
          {m.file && m.id != null && <ReadingLine id={m.id} hidden={subs} />}
          {/* Its torrent's magnet, asked only when tapped (Core says when it is private or gone). */}
          {(m.file || m.queue.length > 0) && m.id != null && <ShareButton kind="movie" id={m.id} />}
        </div>

        {/* Other versions to download: not offered while what is downloading now is not known. */}
        {canDownload && (
          <div className="bg-panel border-line space-y-3 rounded-xl border p-4">
            <h2 className="font-medium">{t('detail.versions')}</h2>
            <ReleasesPanel kind="movie" movieId={m.id!} current={m.queue[0]?.release ?? null} onGrabbed={dropOld} />
            {siteUis.map((u) => (
              <u.TitleSearch key={u.id} kind="movie" query={m.title} year={m.year} onGrabbed={reload} />
            ))}
          </div>
        )}
      </div>

      {subs && <SubtitlesDialog kind="movie" id={m.id!} title={title} onClose={() => setSubs(false)} />}
      {m.id != null && <RemoveFromLibrary kind="movie" id={m.id} title={title} />}
    </section>
  );
}

/**
 * The subtitle languages inside the file. The engine gives one long word ("eng/eng/heb/ara/fre/…") that ran
 * out of the card on a phone: names instead, each once, Hebrew first; a long list folds after two.
 */
function EmbeddedLanguages({ value }: { value: string }) {
  const { t, i18n } = useTranslation();
  const names = languageList(value, i18n.language);
  if (names.length <= 3) return <>{names.join(', ')}</>;
  return (
    <details>
      <summary className="cursor-pointer">
        {names.slice(0, 2).join(', ')} {t('detail.andMore', { n: names.length - 2 })}
      </summary>
      {names.slice(2).join(', ')}
    </details>
  );
}

/** Radarr/Sonarr give genre names in English; translate the common ones. */
export function genreNameFromEnglish(name: string, lang: string): string {
  const ids: Record<string, number> = {
    Action: 28, Adventure: 12, Animation: 16, Comedy: 35, Crime: 80, Documentary: 99, Drama: 18, Family: 10751, Fantasy: 14,
    History: 36, Horror: 27, Music: 10402, Mystery: 9648, Romance: 10749, 'Science Fiction': 878, 'Sci-Fi': 878, Thriller: 53,
    War: 10752, Western: 37, Reality: 10764, Talk: 10767, News: 10763, Soap: 10766, Kids: 10762, Children: 10762, Suspense: 53,
  };
  return ids[name] ? genreName(ids[name], name, lang) : name;
}
