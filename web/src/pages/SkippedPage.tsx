import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useHebrewContent } from '../content.tsx';
import { addErrorText, api, type Candidate, type Kind, type LibraryItem, type TvMonitor } from '../api.ts';
import { useCardClick, usePoll } from '../hooks.ts';
import ReasonChips from '../components/ReasonChips.tsx';
import FollowDialog from '../components/FollowDialog.tsx';

type Sort = 'found' | 'rating' | 'votes' | 'released' | 'title';
const time = (d?: string | null) => (d ? Date.parse(d) || 0 : 0);
const sorters: Record<Sort, (a: Candidate, b: Candidate) => number> = {
  found: (a, b) => b.id - a.id, // newest found first
  rating: (a, b) => (b.imdbRating ?? -1) - (a.imdbRating ?? -1) || (b.imdbVotes ?? 0) - (a.imdbVotes ?? 0),
  votes: (a, b) => (b.imdbVotes ?? 0) - (a.imdbVotes ?? 0),
  released: (a, b) => time(b.releaseDate) - time(a.releaseDate) || (b.year ?? 0) - (a.year ?? 0),
  title: (a, b) => a.title.localeCompare(b.title),
};

export default function SkippedPage() {
  const { t, i18n } = useTranslation();
  const he = useHebrewContent();
  const [kind, setKind] = useState<Kind>('movie');
  const { data, error, reload } = usePoll(() => api.skipped(kind), 60_000, [kind]);
  const [busy, setBusy] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [errs, setErrs] = useState<Record<number, string>>({});
  const fold = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const matches = (c: Candidate) => !q.trim() || [c.title, c.titleHe].some((x) => x && fold(x).includes(fold(q)));
  const [following, setFollowing] = useState<Candidate | null>(null);
  const [sort, setSortState] = useState<Sort>(() => {
    try {
      return (localStorage.getItem('cineharbor.sort.skipped') as Sort) || 'found';
    } catch {
      return 'found';
    }
  });
  const setSort = (v: Sort) => {
    setSortState(v);
    try {
      localStorage.setItem('cineharbor.sort.skipped', v);
    } catch {
      /* private mode: just not remembered */
    }
  };

  const download = async (c: Candidate, monitor?: TvMonitor) => {
    setBusy(c.id);
    try {
      await api.downloadSkipped(c.id, monitor);
      setErrs(({ [c.id]: _, ...rest }) => rest);
      reload();
    } catch (e) {
      // Shown on the card itself: the list may be scrolled far from its top.
      setErrs((x) => ({ ...x, [c.id]: addErrorText(t, e) }));
    } finally {
      setBusy(null);
      setFollowing(null);
    }
  };
  const dismiss = async (c: Candidate) => {
    try {
      await api.dismissSkipped(c.id);
    } catch {
      // Said on the card itself, which stays: the hide was not recorded.
      setErrs((x) => ({ ...x, [c.id]: t('skipped.dismissFailed') }));
      return;
    }
    setErrs(({ [c.id]: _, ...rest }) => rest);
    reload();
  };

  return (
    <section>
      <h1 className="mb-4 text-2xl font-semibold">{t('nav.skipped')}</h1>
      <div className="bg-panel border-line mb-6 inline-flex rounded-xl border p-1">
        {(['movie', 'tv'] as const).map((k) => (
          <button key={k} onClick={() => setKind(k)} className={`rounded-lg px-4 py-1.5 text-sm ${kind === k ? 'bg-accent text-black' : 'text-muted'}`}>
            {t(k === 'movie' ? 'skipped.movies' : 'skipped.tv')}
          </button>
        ))}
      </div>

      {data && data.length > 0 && (
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('skipped.search')}
          className="bg-panel border-line focus:border-accent mb-4 w-full rounded-xl border px-4 py-3 outline-none"
        />
      )}

      {data && data.length > 1 && (
        <label className="text-muted mb-4 flex items-center gap-2 text-sm">
          {t('media.sort.label')}
          <select className="bg-panel border-line rounded-lg border px-2 py-1" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            {(['found', 'rating', 'votes', 'released', 'title'] as const).map((o) => (
              <option key={o} value={o}>{t(`skipped.sort.${o}`)}</option>
            ))}
          </select>
        </label>
      )}

      {data && data.length > 0 && q.trim() && !data.some(matches) && <p className="text-muted mb-4 text-sm">{t('media.noResults')}</p>}

      {!data && !!error && (
        // The list could not be loaded: say so, instead of a page with only the Movies / Shows switch.
        <div className="border-line rounded-xl border border-dashed p-10 text-center">
          <p className="text-red-400">{t('skipped.loadFailed')}</p>
          <button className="border-line hover:border-muted mt-3 rounded-lg border px-3 py-1.5 text-sm" onClick={reload}>
            {t('media.retry')}
          </button>
        </div>
      )}

      {data && data.length === 0 && <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">{t('skipped.empty')}</div>}

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {[...(data ?? [])].filter(matches).sort(sorters[sort]).map((c) => {
          const title = (he && c.titleHe) || c.title;
          const overview = (he && c.overviewHe) || c.overview;
          return (
            <SkippedCard key={c.id} href={`/preview/${c.kind}/${c.tmdbId}`}>
              <Link to={`/preview/${c.kind}/${c.tmdbId}`} className="shrink-0">
                {c.poster ? <img src={c.poster} alt="" loading="lazy" className="h-36 w-24 rounded-lg object-cover" /> : <div className="bg-line h-36 w-24 rounded-lg" />}
              </Link>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="leading-tight font-medium">
                    <Link to={`/preview/${c.kind}/${c.tmdbId}`} className="hover:underline">
                      {title}
                    </Link>{' '}
                    {c.year ? <span className="text-muted text-sm font-normal">({c.year})</span> : null}
                  </h3>
                  <button onClick={() => dismiss(c)} className="text-muted hover:text-white shrink-0 text-xs" title={t('skipped.dismiss')}>
                    ✕
                  </button>
                </div>
                {c.imdbRating != null && (
                  <a href={c.imdbUrl ?? undefined} target="_blank" rel="noreferrer" className="w-fit rounded bg-[#f5c518] px-1.5 py-0.5 text-xs font-bold text-black">
                    IMDb <bdi dir="ltr">{c.imdbRating.toFixed(1)}</bdi>
                  </a>
                )}
                <ReasonChips reasons={c.reasons} />
                <p dir="auto" className="text-muted line-clamp-2 text-start text-xs">{overview}</p>
                <button
                  disabled={busy === c.id}
                  onClick={() => (c.kind === 'tv' ? setFollowing(c) : download(c))}
                  className="bg-accent mt-auto w-fit rounded-lg px-4 py-1 text-sm font-medium text-black disabled:opacity-50"
                >
                  {busy === c.id ? '…' : c.kind === 'tv' ? t('media.follow') : t('media.download')}
                </button>
                {errs[c.id] && <p className="text-xs text-red-400">{errs[c.id]}</p>}
              </div>
            </SkippedCard>
          );
        })}
      </div>

      {following && (
        <FollowDialog
          item={{ title: (he && following.titleHe) || following.title } as LibraryItem}
          onClose={() => setFollowing(null)}
          onConfirm={(m) => download(following, m)}
        />
      )}
    </section>
  );
}

function SkippedCard({ href, children }: { href: string; children: React.ReactNode }) {
  const card = useCardClick(href);
  return (
    <article {...card} className="bg-panel border-line flex gap-3 overflow-hidden rounded-xl border p-3 transition hover:border-white/30">
      {children}
    </article>
  );
}
