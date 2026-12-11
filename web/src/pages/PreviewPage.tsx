import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useHebrewContent } from '../content.tsx';
import { addErrorText, api, type Candidate, type LibraryItem, type TvMonitor } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { overlays } from '../overlayback.ts';
import Hero, { metaLine } from '../components/Hero.tsx';
import ReasonChips from '../components/ReasonChips.tsx';
import FollowDialog from '../components/FollowDialog.tsx';
import { genreNameFromEnglish } from './MovieDetailPage.tsx';
import { factParts, namesInFirstLine, type TitleFacts } from '../facts.ts';

interface Preview {
  kind: 'movie' | 'tv';
  tmdbId: number;
  tvdbId: number | null;
  imdbId: string | null;
  title: string;
  titleHe: string | null;
  overview: string | null;
  overviewHe: string | null;
  tagline: string | null;
  year: number | null;
  releaseDate: string | null;
  runtime: number | null;
  seasons: number | null;
  episodes: number | null;
  status: string | null;
  genres: string[];
  networks: string[];
  poster: string | null;
  backdrop: string | null;
  cast: { name: string; character: string | null; photo: string | null }[];
  trailer: string | null;
  candidate: Candidate | null;
  /** Where it was made, its language, who made it; missing from a Core from before. */
  facts?: TitleFacts;
}

/** A movie or show that is not in the library yet: details, cast, trailer — and Download / Follow. */
export default function PreviewPage() {
  const { kind, tmdbId } = useParams() as { kind: 'movie' | 'tv'; tmdbId: string };
  const { t, i18n } = useTranslation();
  const he = useHebrewContent();
  const nav = useNavigate();
  const { data: p, error } = usePoll(() => fetch(`/api/preview/${kind}/${tmdbId}`).then((r) => (r.ok ? (r.json() as Promise<Preview>) : Promise.reject(r.status))), 0, [kind, tmdbId]);
  const [busy, setBusy] = useState(false);
  const [following, setFollowing] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Home has recorded the hide: said in the place of the Hide button.
  const [hidden, setHidden] = useState(false);
  // One request of this page at a time (an add or a hide): set before anything is awaited, so a second tap in the
  // same moment sends nothing.
  const out = useRef(false);
  // The preview is still the page on the screen: a hide that answers after it was left moves nothing.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  if (error) return <p className="text-muted">{t('preview.unavailable')}</p>;
  if (!p) return <p className="text-muted">{t('common.loading')}</p>;

  const title = (he && p.titleHe) || p.title;
  const overview = (he && p.overviewHe) || p.overview;
  const facts = factParts(p.facts, p.kind, i18n.language, (k, v) => t(k, v));
  const meta = metaLine([
    p.year,
    p.kind === 'movie' && p.runtime ? t('preview.minutes', { n: p.runtime }) : null,
    p.kind === 'tv' && p.seasons ? t('preview.seasons', { n: p.seasons, e: p.episodes ?? '?' }) : null,
    // The same names (a show's networks, a film's companies) are said once: in the line under this one when it has them.
    ...namesInFirstLine(p.facts, p.kind, p.networks),
    p.genres.map((g) => genreNameFromEnglish(g, i18n.language)).join(', '),
  ]);

  const go = async (monitor?: TvMonitor) => {
    if (out.current) return;
    out.current = true;
    setBusy(true);
    try {
      if (p.candidate) await api.downloadSkipped(p.candidate.id, monitor);
      else if (p.kind === 'movie') await api.addMovie(p.tmdbId);
      else if (p.tvdbId) await api.addShow(p.tvdbId, monitor ?? 'latestSeason');
      setDone(true);
      setErr(null);
      setFollowing(false);
    } catch (e) {
      // A failed Follow keeps its dialog open with the reason, so the choice is not lost.
      setErr(addErrorText(t, e));
    } finally {
      out.current = false;
      setBusy(false);
    }
  };
  const dismiss = async () => {
    if (!p.candidate || out.current) return;
    out.current = true;
    setBusy(true);
    setErr(null);
    try {
      await api.dismissSkipped(p.candidate.id);
    } catch {
      setErr(t('skipped.dismissFailed'));
      return;
    } finally {
      out.current = false;
      setBusy(false);
    }
    setHidden(true);
    // Back to the page he came from, only while that is still this page's own move: the preview is on the screen,
    // and nothing of the Back helper's is open, waiting or on its way. A step back under an open sheet would land on
    // the sheet's entry and close it as if he had pressed Back; a page left meanwhile is never pulled back. And only
    // when he came from a page of the app: a preview that is the first page of the app in its tab (a bookmark, a
    // typed address) has the site that was open before under it, and the step would leave the app. The router
    // numbers its entries from 0 (`idx`, which the Back button of a title's page reads too, Hero.tsx). Otherwise the
    // preview stays, saying it is hidden, and his own Back leaves it.
    const cameFromTheApp = !!(window.history.state as { idx?: number } | null)?.idx;
    if (shown.current && overlays().quiet() && cameFromTheApp) nav(-1);
  };
  const canAdd = p.kind === 'movie' || !!p.tvdbId || !!p.candidate;

  return (
    <section className="max-w-5xl">
      <Hero backdrop={p.backdrop} poster={p.poster} title={title} meta={meta} facts={facts} rating={p.candidate?.imdbRating ?? null} votes={p.candidate?.imdbVotes ?? null} imdbUrl={p.imdbId ? `https://www.imdb.com/title/${p.imdbId}/` : null}>
        {p.tagline && <p className="text-sm italic opacity-80" dir="auto">{p.tagline}</p>}
        <div className="flex flex-wrap gap-2">
          {canAdd && (
            <button className="bg-accent rounded-lg px-4 py-1.5 text-sm font-medium text-black disabled:opacity-50" disabled={busy || done} onClick={() => (p.kind === 'tv' ? (setErr(null), setFollowing(true)) : go())}>
              {done ? `✓ ${t('preview.added')}` : p.kind === 'tv' ? t('media.follow') : t('media.download')}
            </button>
          )}
          {p.trailer && (
            <a className="border-line rounded-lg border px-4 py-1.5 text-sm" href={p.trailer} target="_blank" rel="noreferrer">
              ▶ {t('preview.trailer')}
            </a>
          )}
          {p.candidate && !done && hidden && <span className="text-muted px-2 py-1.5 text-sm">{`✓ ${t('skipped.dismissed')}`}</span>}
          {p.candidate && !done && !hidden && (
            <button className="text-muted px-2 text-sm underline disabled:opacity-50" disabled={busy} onClick={dismiss}>
              {t('skipped.dismiss')}
            </button>
          )}
        </div>
        {err && !following && <p className="text-sm text-red-400">{err}</p>}
      </Hero>

      {p.candidate && p.candidate.reasons.length > 0 && (
        <div className="mb-4">
          <p className="text-muted mb-1 text-sm">{t('preview.why')}</p>
          <ReasonChips reasons={p.candidate.reasons} />
        </div>
      )}
      {overview && <p dir="auto" className="mb-8 max-w-3xl text-start leading-relaxed">{overview}</p>}

      {p.cast.length > 0 && (
        <div>
          <h2 className="mb-3 text-lg font-medium">{t('preview.cast')}</h2>
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
            {p.cast.map((c) => (
              <div key={`${c.name}-${c.character}`} className="min-w-0 text-center text-xs break-words">
                {c.photo ? <img src={c.photo} alt="" loading="lazy" className="mb-1 aspect-[2/3] w-full rounded-lg object-cover" /> : <div className="bg-line mb-1 aspect-[2/3] w-full rounded-lg" />}
                <div className="font-medium">{c.name}</div>
                {c.character && <div className="text-muted">{c.character}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {following && <FollowDialog item={{ title } as LibraryItem} error={err} onClose={() => setFollowing(false)} onConfirm={(m) => go(m)} />}
    </section>
  );
}
