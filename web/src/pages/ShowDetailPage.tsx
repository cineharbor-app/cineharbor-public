import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useHebrewContent } from '../content.tsx';
import { ApiError, api, failReason, formatBytes, type BringOffers, type EpisodeRow, type ShiftedSeasons } from '../api.ts';
import BringButton from '../components/BringFromDownload.tsx';
import { pausedRefusalKey } from '../paused.ts';
import { usePoll } from '../hooks.ts';
import { downloadsKnown } from '../pollflight.ts';
import QueueControls from '../components/QueueControls.tsx';
import SeasonPacksPanel from '../components/SeasonPacksPanel.tsx';
import { PlaceSeason } from '../components/PlaceByTitle.tsx';
import { EpisodeCheckCard, NumberingCard } from '../components/ShowNumbering.tsx';
import SeriesPacksPanel from '../components/SeriesPacksPanel.tsx';
import Hero, { metaLine } from '../components/Hero.tsx';
import ReleasesPanel, { sameRelease } from '../components/ReleasesPanel.tsx';
import SubtitlesDialog from '../components/SubtitlesDialog.tsx';
import WatchButton, { usePlexPositions } from '../components/WatchButton.tsx';
import FlightButton from '../components/FlightButton.tsx';
import ShareButton, { useShare } from '../components/ShareButton.tsx';
import { shareOffered } from '../share.ts';
import Sheet, { SheetRow } from '../components/Sheet.tsx';
import { useNowPlaying } from '../nowplaying.ts';
import { pageOf } from '../stopremove.ts';
import DiskPlacement, { movePlaceWords, type MovePlace } from '../components/DiskPlacement.tsx';
import { watchable } from '../watchable.ts';
import RemoveFromLibrary from '../components/RemoveFromLibrary.tsx';
import { siteUis } from '../sites/ui.ts';
import { genreNameFromEnglish } from './MovieDetailPage.tsx';
import { factParts, networkInFirstLine } from '../facts.ts';
import { askConfirm } from '../components/ConfirmDialog.tsx';
import PageLoadState from '../components/PageLoadState.tsx';
import StaleNote from '../components/StaleNote.tsx';
import RawDetails from '../components/RawDetails.tsx';
import { queueProblemKey } from '../engineText.ts';
import { useLibraryChanged } from '../nowplaying.ts';
import { timeLeftWords } from '../timeleft.ts';

const STATUS_STYLE: Record<EpisodeRow['status'], string> = {
  downloaded: 'text-green-400',
  downloading: 'text-accent',
  upcoming: 'text-muted',
  wanted: 'text-red-300',
  skipped: 'text-muted',
};

/** A season whose missing episodes are all downloading: one line, with the pack's progress when it is one pack. */
function SeasonOnTheWay({ episodes }: { episodes: EpisodeRow[] }) {
  const { t } = useTranslation();
  const first = episodes[0];
  const onePack = episodes.length > 1 && !!first?.hash && episodes.every((e) => e.hash === first.hash);
  if (!onePack) return <span className="text-accent text-sm">{t('detail.seasonAllOnTheWay')}</span>;
  return (
    <span className="text-accent text-sm">
      {t('detail.seasonOnePack', { p: Math.round((first.progress ?? 0) * 100) })}
      {/* "time left" and the time stay on one line: a clock alone at the end of a line reads as a separate number. */}
      {first.download?.timeleft && <> · <span className="whitespace-nowrap">{t('home.left', { time: timeLeftWords(first.download.timeleft, t) })}</span></>}
    </span>
  );
}

export default function ShowDetailPage() {
  const id = Number(useParams().id);
  const { t, i18n } = useTranslation();
  const he = useHebrewContent();
  const { data: s, error, reload, late } = usePoll(() => api.show(id), 15_000, [id]);
  // One of its episodes removed by "stop and remove" from the TV's controls: shown at once.
  useLibraryChanged('tv', id, reload);
  const [open, setOpen] = useState<number | null>(null);
  // Seasons whose files may sit in the wrong episodes (core/src/engines/shiftedseasons.ts), read once per visit and again
  // every 20 s while a run of "Put each file in its own episode" is on its way. Not answered: nothing is offered.
  const [shifted, setShifted] = useState<ShiftedSeasons | null>(null);
  const [shiftedAsk, setShiftedAsk] = useState(0);
  useEffect(() => {
    let live = true;
    api.shiftedSeasons(id).then((a) => live && setShifted(a), () => {});
    return () => void (live = false);
  }, [id, shiftedAsk]);
  // How Plex counts this show's episodes (components/ShowNumbering.tsx): once it changed, the seasons are read again.
  const seasonsAgain = useCallback(() => setShiftedAsk((n) => n + 1), []);
  const runOnTheWay = !!shifted?.runs.some((r) => r.phase === 'moving' || r.phase === 'sending' || r.phase === 'sent');
  useEffect(() => {
    if (!runOnTheWay) return;
    const timer = setInterval(() => setShiftedAsk((n) => n + 1), 20_000);
    return () => clearInterval(timer);
  }, [runOnTheWay]);
  // An OK waiting for the download program (core/src/engines/seasonwait.ts): its minutes left and its end, every minute.
  const waiting = !runOnTheWay && !!shifted?.waits?.some((w) => w.phase !== 'ended');
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setShiftedAsk((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, [waiting]);
  const [episode, setEpisode] = useState<EpisodeRow | null>(null);
  /** The episode whose download is being managed (move up, another version, cancel). */
  const [queueFor, setQueueFor] = useState<number | null>(null);
  /** The season whose packs are listed. */
  const [packsFor, setPacksFor] = useState<number | null>(null);
  const [showSeriesPacks, setShowSeriesPacks] = useState(false);
  /**
   * Another version (or a pack) was taken for an episode that is already downloading: drop the old
   * download (not blocklisted — it was fine, just slow), unless it is a season pack other episodes need
   * too, or a private site's download that still owes its sharing (the server refuses).
   */
  const dropOld = async (e: EpisodeRow) => {
    if (!s || e.queueId == null) return;
    const sharing = s.seasons.flatMap((x) => x.episodes).filter((x) => x.hash && x.hash === e.hash).length;
    if (sharing <= 1) await api.removeFromQueue({ kind: 'tv', queueId: e.queueId, libraryId: s.id ?? null, episodeId: e.id }, false).catch(() => {});
  };
  const [subsFor, setSubsFor] = useState<EpisodeRow | null>(null);
  // The "⋯" of a downloaded episode: its subtitles and its available versions, in a small sheet (one opening, one key).
  const [moreFor, setMoreFor] = useState<{ e: EpisodeRow; season: number; n: number } | null>(null);
  const sharing = useShare();
  // Where Plex says each episode was stopped ("Continue from 41:15"), and what plays now on a TV (the mini player's look).
  const positions = usePlexPositions(s ? { kind: 'show', imdb: s.imdbId, tmdb: s.tmdbId, tvdb: s.tvdbId, title: s.title, year: s.year } : null);
  const nowPlaying = useNowPlaying();
  // Its place in a move-all of Core's own (or its cancel): its episodes say "In the library — being moved…", never
  // "Missing" or "Downloading", while Plex can play them. A refusal or no answer keeps the last good one.
  const { data: place } = usePoll(
    () => (s?.id != null ? fetch(`/api/library-disks/item?kind=tv&id=${s.id}`).then((r) => (r.ok ? (r.json() as Promise<{ moveAll?: MovePlace | null }>) : Promise.reject(new Error(String(r.status))))) : Promise.resolve(null)),
    30_000,
    [s?.id],
  );
  const moving = place?.moveAll ?? null;
  const [requested, setRequested] = useState<Set<string>>(new Set());
  /** Searches asked and not answered yet ('…'), and the ones that failed, with the reason to show. */
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Record<string, string>>({});
  // Opened at one episode (from Home or "Recently watched"): ?season=24&episode=1 — open that season and
  // scroll to the episode (or to the season, for a season pack). Once, after the season is on screen.
  const params = new URLSearchParams(window.location.search);
  const focusSeason = params.get('season') != null ? Number(params.get('season')) : null;
  const focusEpisode = params.get('episode') != null ? Number(params.get('episode')) : null;
  const [scrolled, setScrolled] = useState(false);
  // "Bring it from the download" (core/src/engines/bringfrom.ts): the open season's missing episodes that a download
  // already in the download program has, read when the season opens and again after a tap; every 20 s while one is on
  // its way. Not answered: nothing offered.
  const [bringOf, setBringOf] = useState<BringOffers | null>(null);
  const [bringAsk, setBringAsk] = useState(0);
  const seasonNow = open ?? s?.seasons[0]?.number ?? null;
  const wantedNow = s?.seasons.find((x) => x.number === seasonNow)?.episodes.filter((e) => e.status === 'wanted' || e.status === 'skipped').length ?? 0;
  useEffect(() => {
    if (seasonNow == null || seasonNow < 1 || !wantedNow) return setBringOf(null);
    let live = true;
    api.bringOffers(id, seasonNow).then(
      (a) => live && setBringOf(a),
      () => live && setBringOf(null),
    );
    return () => void (live = false);
  }, [id, seasonNow, wantedNow, bringAsk]);
  // Also while an episode waits for the bring before it: offered the moment that one is in.
  const bringing = !!bringOf?.onTheWay.length || !!bringOf?.search || !!bringOf?.refused?.some((x) => x.why === 'waiting_run');
  useEffect(() => {
    if (!bringing) return;
    const timer = setInterval(() => (setBringAsk((n) => n + 1), reload()), 20_000);
    return () => clearInterval(timer);
  }, [bringing, reload]);
  const brought = () => {
    setBringAsk((n) => n + 1);
    setShiftedAsk((n) => n + 1);
    setTimeout(reload, 3000);
  };
  /** Said under a button that did something more than it says (a search that first brought episodes from a download). */
  const [notes, setNotes] = useState<Record<string, string>>({});
  useEffect(() => {
    if (focusSeason == null || !s) return;
    if (open !== focusSeason && !scrolled) {
      setOpen(focusSeason);
      return;
    }
    if (scrolled) return;
    const id = focusEpisode != null ? `ep-${focusSeason}-${focusEpisode}` : `season-${focusSeason}`;
    setScrolled(true);
    // Not on the page (a special, or the other site's numbering): nothing to scroll to. Marked done all the
    // same, or every season tapped open was forced shut again, back to this one.
    if (!document.getElementById(id)) return;
    // The rows above keep growing for a moment (each episode's TV buttons load after the page): keep the
    // episode in view while that settles — until the viewer scrolls or touches the page themselves.
    let stop = false;
    const quit = () => (stop = true);
    for (const ev of ['wheel', 'touchstart', 'keydown', 'mousedown'] as const) window.addEventListener(ev, quit, { once: true, passive: true });
    const center = () => !stop && document.getElementById(id)?.scrollIntoView({ block: 'center' });
    center();
    [150, 400, 800, 1300, 2000, 2800].forEach((ms) => setTimeout(center, ms));
  }, [focusSeason, focusEpisode, !!s, open, scrolled]);
  if (!s) return <PageLoadState error={error} backTo="/tv" onRetry={reload} late={late} />;
  // Nothing that starts a download is offered while the downloads' part of this page is not known (an episode that
  // is downloading would be drawn as missing, and a second release could be taken).
  // Nor while the show waits in the move's queue or is being moved: the move takes new downloads of it out again.
  const canDownload = downloadsKnown(s) && !moving;

  const title = (he && s.titleHe) || s.title;
  const overview = (he ? s.overviewHe : s.overviewEn) || s.overviewEn || s.overview;
  const facts = factParts(s.facts, 'tv', i18n.language, (k, v) => t(k, v));
  // The network is said once: in the line under this one when that line names the show's networks.
  const meta = metaLine([s.year, networkInFirstLine(s.facts, s.network), s.seriesStatus ? t(`detail.seriesStatus.${s.seriesStatus}`, { defaultValue: s.seriesStatus }) : null, s.genres.map((g) => genreNameFromEnglish(g, i18n.language)).join(', ')]);
  const openSeason = open ?? s.seasons[0]?.number ?? null;
  // Really missing: aired, not on disk and not downloading (a pack on its way is not "missing").
  type Season = (typeof s.seasons)[number];
  // In a followed season, an episode the owner stopped looking for is not missing: "Download season" would follow it again.
  const missingIn = (x: Season) => x.episodes.filter((e) => e.status === 'wanted' || (e.status === 'skipped' && !x.monitored)).length;
  const downloadingIn = (x: Season) => x.episodes.filter((e) => e.status === 'downloading');
  const missing = s.seasons.reduce((n, x) => n + missingIn(x), 0);
  const onTheWay = s.seasons.reduce((n, x) => n + downloadingIn(x).length, 0);

  const request = async (key: string, body: Parameters<typeof api.searchNow>[0]) => {
    setPending((p) => new Set(p).add(key));
    setFailed(({ [key]: _, ...rest }) => rest);
    try {
      const a = await api.searchNow(body);
      setRequested((r) => new Set(r).add(key));
      // A show's or season's search first brings what a download already here has (core/src/engines/bringfrom.ts), in
      // the background: said, and the season read again (its line then says how far it got).
      if (a?.bringing) {
        setNotes((x) => ({ ...x, [key]: t('bring.searchStarted') }));
        brought();
      }
      setTimeout(reload, 3000);
    } catch (e) {
      // Said under the button: before, a failed search left the button as it was, as if nothing happened.
      // Paused downloads: trying again cannot work, so the line says who holds the pause, with no "try again".
      const text = e instanceof ApiError && e.code === 'downloads_paused' ? t(await pausedRefusalKey('failure.searchPaused')) : t('failure.searchNotStarted', { reason: failReason(t, e) });
      setFailed((f) => ({ ...f, [key]: text }));
    } finally {
      setPending((p) => {
        const n = new Set(p);
        n.delete(key);
        return n;
      });
    }
  };
  /** "Stop looking for this episode" / "Look for it again": the episode's own flag; the page shows the result once read again. */
  const follow = async (e: EpisodeRow, followed: boolean) => {
    const key = `f${e.id}`;
    setPending((p) => new Set(p).add(key));
    setFailed(({ [key]: _, ...rest }) => rest);
    try {
      await api.followEpisodes([e.id], followed);
      reload();
    } catch {
      setFailed((f) => ({ ...f, [key]: t('detail.followFailed') }));
    } finally {
      setPending((p) => {
        const n = new Set(p);
        n.delete(key);
        return n;
      });
    }
  };
  const label = (key: string, idle: string, done: string) => (requested.has(key) ? done : pending.has(key) ? '…' : idle);
  const failure = (key: string) => (failed[key] ? <p className="basis-full text-xs text-red-400">{failed[key]}</p> : notes[key] ? <p data-bring-note className="basis-full text-xs text-green-400">{notes[key]}</p> : null);

  return (
    <section className="max-w-5xl">
      <Hero note={<StaleNote of={s} />} backTo="/tv" backdrop={s.backdrop} poster={s.poster} title={title} meta={meta} facts={facts} rating={s.imdbRating} votes={s.imdbVotes} imdbUrl={s.imdbUrl}>
        {s.episodes && <p className="text-sm">{t('detail.episodesOf', { have: s.episodes.have, total: s.episodes.total })} · <bdi dir="ltr">{formatBytes(s.sizeOnDisk)}</bdi></p>}
        {s.id != null && <DiskPlacement kind="tv" id={s.id} />}
        {s.seasons.some((x) => x.have > 0) && <FlightButton kind="show" q={{ imdb: s.imdbId, tmdb: s.tmdbId, tvdb: s.tvdbId, title: s.title, year: s.year }} />}
        {canDownload && missing > 0 && (
          <button
            className="bg-accent mt-2 rounded-lg px-4 py-1.5 text-sm font-medium text-black disabled:opacity-50"
            disabled={requested.has('all') || pending.has('all')}
            onClick={async () => {
              const q = onTheWay ? t('detail.confirmDownloadAllBusy', { n: missing, d: onTheWay }) : t('detail.confirmDownloadAll', { n: missing });
              if (await askConfirm(q)) void request('all', { kind: 'tv', seriesId: s.id! });
            }}
          >
            {label('all', t('detail.downloadAll'), `✓ ${t('detail.searching')}`)}
          </button>
        )}
        {failure('all')}
      </Hero>
      {/* The downloads' part of this page is not known right now: one quiet line, the rest stays. */}
      {s.notKnown?.includes('downloads') && !s.stale && <p className="text-muted mb-4 text-sm" data-not-known="downloads">{t('media.downloadsUnknown')}</p>}

      {overview && <p dir="auto" className="mb-8 max-w-3xl text-start leading-relaxed">{overview}</p>}

      {canDownload && s.seasons.some((x) => x.have < x.aired) && (
        <details className="bg-panel border-line mb-3 rounded-xl border p-4" onToggle={(e) => setShowSeriesPacks((e.target as HTMLDetailsElement).open)}>
          <summary className="cursor-pointer text-sm font-medium">📦 {t('seriesPacks.title')}</summary>
          {showSeriesPacks && (
            <div className="mt-3 space-y-4">
              <p className="text-sm">{t('seriesPacks.whatToPick')}</p>
              {siteUis.map((u) => (
                <u.PacksSection key={u.id} query={s.title} year={s.year ?? undefined} seriesId={s.id!} onGrabbed={reload} />
              ))}
              <section className="border-line space-y-2 border-t pt-4">
                <h3 className="text-sm font-medium">{t('seriesPacks.publicTitle')}</h3>
                <SeriesPacksPanel seriesId={s.id!} seasons={s.seasons.map((x) => x.number).filter((n) => n > 0).sort((a, b) => a - b)} />
              </section>
            </div>
          )}
        </details>
      )}
      {s.id != null && (s.episodes?.have ?? 0) > 0 && (
        <div className="mb-3 space-y-3">
          <NumberingCard seriesId={s.id} onChanged={seasonsAgain} />
          <EpisodeCheckCard seriesId={s.id} />
        </div>
      )}
      <div className="space-y-3">
        {s.seasons.map((season) => (
          <div key={season.number} id={`season-${season.number}`} className="bg-panel border-line overflow-hidden rounded-xl border">
            <button className="flex w-full items-center gap-3 p-4 text-start" onClick={() => setOpen(openSeason === season.number ? -1 : season.number)}>
              <span className="font-medium">{t('detail.season', { n: season.number })}</span>
              <span className="text-muted text-sm">{t('detail.episodesOf', { have: season.have, total: season.total })}</span>
              <div className="bg-line ms-auto hidden h-1.5 w-32 overflow-hidden rounded sm:block">
                <div className="h-full bg-green-500" style={{ width: `${season.total ? (season.have / season.total) * 100 : 0}%` }} />
              </div>
              <span className="text-muted">{openSeason === season.number ? '▴' : '▾'}</span>
            </button>
            {openSeason === season.number && (
              <div className="border-line border-t">
                {/* "Download all missing" bringing first from a download already here, then searching (core/src/engines/bringfrom.ts). */}
                {/* Packs first (core/src/engines/packsfirst.ts): the whole show in one download, else season by season. */}
                {bringOf?.season === season.number && bringOf.search && (bringOf.search.phase === 'packs' || bringOf.search.pack) && (
                  <p data-packs-first={bringOf.search.pack ?? 'looking'} className="text-accent border-line border-t px-4 py-2 text-sm">
                    {t(bringOf.search.pack === 'taken' ? 'bring.packFound' : bringOf.search.pack === 'none' ? 'bring.packNone' : 'bring.packLooking')}
                  </p>
                )}
                {bringOf?.season === season.number && bringOf.search && bringOf.search.phase !== 'packs' && !(bringOf.search.phase === 'waiting' && !bringOf.search.brought) && (
                  <p data-bring-search={bringOf.search.phase} className="text-accent border-line border-t px-4 py-2 text-sm">
                    {bringOf.search.phase === 'waiting' ? t(bringOf.search.searched ? 'bring.searchWaiting' : 'bring.searchWaitingAll', { n: bringOf.search.brought }) : t('bring.searchPlanning')}
                  </p>
                )}
                {s.id != null && season.number >= 1 && (season.have > 0 || shifted?.seasons.some((x) => x.season === season.number) || shifted?.runs.some((r) => r.season === season.number) || shifted?.waits?.some((w) => w.season === season.number) || shifted?.partly?.some((x) => x.season === season.number)) && (
                  <PlaceSeason
                    seriesId={s.id}
                    season={season.number}
                    name={s.title}
                    run={shifted?.runs.find((r) => r.season === season.number) ?? null}
                    wait={shifted?.waits?.find((w) => w.season === season.number) ?? null}
                    partly={shifted?.partly?.find((x) => x.season === season.number) ?? null}
                    flagged={!!shifted?.seasons.some((x) => x.season === season.number)}
                    onDone={() => (setShiftedAsk((n) => n + 1), reload())}
                  />
                )}
                {canDownload && season.have < season.aired && (
                  <div className="space-y-3 p-3">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                      {missingIn(season) > 0 ? (
                        <button
                          className="bg-accent rounded-lg px-4 py-1.5 text-sm font-medium text-black disabled:opacity-50"
                          disabled={requested.has(`s${season.number}`) || pending.has(`s${season.number}`)}
                          onClick={() => request(`s${season.number}`, { kind: 'tv', seriesId: s.id!, seasonNumber: season.number })}
                        >
                          {label(`s${season.number}`, t('detail.downloadSeason'), `✓ ${t('detail.searching')}`)}
                        </button>
                      ) : (
                        // Nothing left to ask for: "Download season" would only start a second search for episodes on their way.
                        <SeasonOnTheWay episodes={downloadingIn(season)} />
                      )}
                      {/* The other way (a pack): secondary, so "Download season" stays the clear first choice. */}
                      <button className="text-muted text-sm underline" onClick={() => setPacksFor(packsFor === season.number ? null : season.number)} aria-expanded={packsFor === season.number}>
                        📦 {t('packs.choose')} {packsFor === season.number ? '▴' : '▾'}
                      </button>
                      {failure(`s${season.number}`)}
                    </div>
                    {packsFor === season.number && <SeasonPacksPanel seriesId={s.id!} season={season.number} onGrabbed={() => setTimeout(reload, 3000)} />}
                  </div>
                )}
                <ul>
                  {season.episodes.map((e) => (
                    <li
                      key={e.id}
                      id={`ep-${season.number}-${e.number}`}
                      className={`border-line flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-2.5 text-sm ${season.number === focusSeason && e.number === focusEpisode ? 'bg-accent/10' : ''}`}
                    >
                      <span className="text-muted w-8 shrink-0" dir="ltr">E{String(e.number).padStart(2, '0')}</span>
                      {/* Keeps room for the title: when the buttons do not fit beside it, they move to the next line. */}
                      <span className="min-w-[8rem] flex-1 truncate" dir="auto">{e.title}</span>
                      {e.airDate && <span className="text-muted hidden text-xs sm:inline">{new Date(e.airDate).toLocaleDateString(i18n.language)}</span>}
                      <span className={`text-xs ${moving && e.status !== 'downloaded' && positions.inPlex(season.number, e.number) ? 'text-sky-300' : STATUS_STYLE[e.status]}`} data-episode-status>
                        {/* Plex can play it while the engine says otherwise: in the library, the download line beside it. */}
                        {e.status !== 'downloaded' && positions.inPlex(season.number, e.number) && (moving ? movePlaceWords(t, moving) : `${t('detail.inLibrary')} · `)}
                        {e.status !== 'downloaded' && positions.inPlex(season.number, e.number) && moving ? null : e.status === 'downloaded' ? (
                          <bdi dir="ltr">{[e.quality, e.hdr].filter(Boolean).join(' · ')}</bdi>
                        ) : e.status === 'downloading' && e.progress != null ? (
                          `${t('detail.status.downloading')} ${Math.round(e.progress * 100)}%`
                        ) : (
                          t(`detail.status.${e.status}`)
                        )}
                      </span>
                      <span className="ms-auto flex flex-wrap items-center justify-end gap-1">
                        {/* One watch button (its sheet holds every place) and a "⋯" for subtitles and versions: two lines at most. */}
                        {watchable(e.status, positions.inPlex(season.number, e.number)) &&
                          (() => {
                            const on = nowPlaying.find((x) => {
                              const p = pageOf(x.href);
                              return p?.kind === 'tv' && p.id === s.id && p.season === season.number && p.episode === e.number;
                            });
                            return (
                              <WatchButton
                                from="episodeRow"
                                q={{ kind: 'episode', tvdb: s.tvdbId, imdb: s.imdbId, tmdb: s.tmdbId, title: s.title, year: s.year, season: season.number, episode: e.number }}
                                offsetMs={positions.episode(season.number, e.number)}
                                positionKnown={positions.known}
                                refreshPosition={async () => (await positions.refresh()).episodes?.find((x) => x.season === season.number && x.episode === e.number)?.offsetMs ?? null}
                                playing={on ? { player: on.player, name: on.name } : null}
                              />
                            );
                          })()}
                        {e.status === 'downloaded' && (
                          <button
                            data-episode-more
                            className="border-line text-muted inline-flex h-11 w-11 items-center justify-center rounded-lg border text-lg"
                            aria-label={t('watch.more')}
                            aria-haspopup="dialog"
                            onClick={() => setMoreFor({ e, season: season.number, n: e.number })}
                          >
                            ⋯
                          </button>
                        )}
                        {e.status === 'downloading' && e.queueId != null && (
                          <button className="border-line rounded border px-2 py-0.5 text-xs" onClick={() => setQueueFor(queueFor === e.id ? null : e.id)}>
                            {t('detail.manageDownload')}
                          </button>
                        )}
                        {/* Its file is in a download already here (by its title): brought by a link, nothing downloaded again. */}
                        {canDownload && (e.status === 'wanted' || e.status === 'skipped') && bringOf?.season === season.number && s.id != null &&
                          (bringOf.onTheWay.includes(e.id) ? (
                            <span data-bring-on-the-way className="text-accent text-xs">{t('bring.onTheWay')}</span>
                          ) : bringOf.offers.some((o) => o.episodeId === e.id) ? (
                            <BringButton seriesId={s.id} season={season.number} episodeId={e.id} number={e.number} via="episode" label={t('bring.rowButton')} primary onDone={brought} />
                          ) : null)}
                        {canDownload && (e.status === 'wanted' || e.status === 'skipped' || e.status === 'downloading') && (
                          <button className="border-line rounded border px-2 py-0.5 text-xs" onClick={() => setEpisode(episode?.id === e.id ? null : e)}>
                            {t('detail.versions')}
                          </button>
                        )}
                        {canDownload && (e.status === 'wanted' || e.status === 'skipped') && (
                          <button
                            className="border-accent text-accent rounded border px-2 py-0.5 text-xs disabled:opacity-50"
                            disabled={requested.has(`e${e.id}`) || pending.has(`e${e.id}`)}
                            onClick={() => request(`e${e.id}`, { kind: 'tv', seriesId: s.id!, episodeIds: [e.id] })}
                          >
                            {label(`e${e.id}`, t('media.download'), '✓')}
                          </button>
                        )}
                        {/* A followed season's missing episode can be left alone (one the library numbers as an extra episode), and taken back. */}
                        {canDownload && season.monitored && (e.status === 'wanted' || e.status === 'skipped') && (
                          <button data-episode-follow={e.status === 'wanted' ? 'stop' : 'again'} className="text-muted px-1 py-0.5 text-xs underline disabled:opacity-50" disabled={pending.has(`f${e.id}`)} onClick={() => void follow(e, e.status !== 'wanted')}>
                            {pending.has(`f${e.id}`) ? '…' : t(e.status === 'wanted' ? 'detail.stopLooking' : 'detail.lookAgain')}
                          </button>
                        )}
                      </span>
                      {failure(`e${e.id}`)}
                      {failure(`f${e.id}`)}
                      {/* A download here names this episode but it is not offered: why, in plain words (core/src/engines/placeseason.ts). */}
                      {canDownload && (e.status === 'wanted' || e.status === 'skipped') && bringOf?.season === season.number && !bringOf.onTheWay.includes(e.id) && !bringOf.offers.some((o) => o.episodeId === e.id) && (() => {
                        const r = bringOf.refused?.find((x) => x.episodeId === e.id);
                        return r ? <p data-bring-refused={r.why} className="text-muted basis-full text-xs">{t(`bring.why.${r.why}`)}</p> : null;
                      })()}
                      {queueFor === e.id && e.queueId != null && (
                        <div className="w-full">
                          {e.download && (
                            <div className="bg-bg mb-1 rounded-lg p-2 text-xs">
                              <div className="text-muted">⬇ {t('detail.nowDownloading')}:</div>
                              <div className="break-all" dir="ltr">
                                {e.download.release}
                              </div>
                              <div className="text-muted mt-0.5" dir="ltr">
                                {[e.download.quality, e.download.indexer, e.download.timeleft && timeLeftWords(e.download.timeleft, t)].filter(Boolean).join(' · ')}
                              </div>
                              {e.download.problem && (
                                <>
                                  <div className="mt-0.5 text-red-400">{t(queueProblemKey(e.download.problem))}</div>
                                  <RawDetails text={e.download.problem} />
                                </>
                              )}
                            </div>
                          )}
                          {/* An episode always has something to search for; the engine grabbed it when its record names a site. */}
                          <QueueControls compact item={{ kind: 'tv', queueId: e.queueId, libraryId: s.id ?? null, episodeId: e.id, hash: e.hash ?? null, title, subtitle: `S${String(season.number).padStart(2, '0')}E${String(e.number).padStart(2, '0')}`, searchable: true, grabbed: !!e.download?.indexer?.trim() }} onChange={() => (setQueueFor(null), reload())} reread={reload} />
                          {s.id != null && shareOffered({ indexer: e.download?.indexer }) && <ShareButton kind="tv" id={s.id} episodeId={e.id} className="border-line mt-1 rounded border px-2 py-0.5 text-xs disabled:opacity-50" />}
                        </div>
                      )}
                      {canDownload && episode?.id === e.id && (
                        <div className="w-full pt-2">
                          <ReleasesPanel
                            kind="tv"
                            episodeId={e.id}
                            current={e.download?.release ?? null}
                            onGrabbed={async () => {
                              await dropOld(e);
                              reload();
                            }}
                          />
                          <div className="border-line mt-3 border-t pt-3">
                            <div className="mb-2 text-sm font-medium">📦 {t('packs.fromPack')}</div>
                            <SeasonPacksPanel
                              seriesId={s.id!}
                              season={season.number}
                              episode={{ id: e.id, number: e.number }}
                              current={e.download?.release ?? null}
                              onGrabbed={async (what, r) => {
                                // The pack this episode already downloads from is not "the old download": dropping
                                // it would delete the very torrent just taken again.
                                if (what === 'episode' && !(e.download?.release && sameRelease(r.title, e.download.release))) await dropOld(e);
                                setTimeout(reload, 3000);
                              }}
                            />
                          </div>
                          {siteUis.map((u) => (
                            <u.TitleSearch key={u.id} kind="tv" query={s.title} year={s.year ?? undefined} season={season.number} episode={e.number} onGrabbed={reload} bring={s.id != null ? { seriesId: s.id, episodeId: e.id, onDone: brought } : undefined} />
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ))}
      </div>

      {moreFor && (
        <Sheet
          key={`${moreFor.season}-${moreFor.n}`}
          id="episode-more"
          title={t('watch.moreTitle', { n: `\u2068S${String(moreFor.season).padStart(2, '0')}E${String(moreFor.n).padStart(2, '0')}\u2069` }) + (moreFor.e.title ? ` · ${moreFor.e.title}` : '')}
          onClose={() => setMoreFor(null)}
        >
          <SheetRow
            onPress={(sheet) => {
              sheet.close();
              setSubsFor(moreFor.e);
            }}
          >
            {t('detail.subtitles')}
          </SheetRow>
          {canDownload && (
            <SheetRow
              onPress={(sheet) => {
                sheet.close();
                setEpisode(moreFor.e);
              }}
            >
              {t('detail.versions')}
            </SheetRow>
          )}
          {s.id != null && (
            <SheetRow
              onPress={(sheet) => {
                sheet.close();
                void sharing.share('tv', s.id!, moreFor.e.id);
              }}
            >
              {t('share.button')}
            </SheetRow>
          )}
        </Sheet>
      )}
      {subsFor && (
        <SubtitlesDialog
          kind="tv"
          id={subsFor.id}
          seriesId={s.id!}
          title={t('subs.episodeTitle', { show: title, season: s.seasons.find((x) => x.episodes.some((e) => e.id === subsFor.id))?.number ?? '?', episode: subsFor.number })}
          onClose={() => setSubsFor(null)}
        />
      )}
      {s.id != null && (
        <label className="bg-panel border-line mt-3 flex items-start gap-2 rounded-xl border p-3 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={!!s.dvd}
            onChange={(e) =>
              fetch(`/api/show/${s.id}/dvd`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: e.target.checked }) }).then(reload)
            }
          />
          <span>
            {t('detail.dvd')}
            <span className="text-muted block text-xs">{t('detail.dvdHelp')}</span>
          </span>
        </label>
      )}
      {s.id != null && <RemoveFromLibrary kind="tv" id={s.id} title={title} onChanged={reload} />}
    </section>
  );
}
