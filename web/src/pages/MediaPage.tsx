import { useEffect, useState } from 'react';
import StaleNote from '../components/StaleNote.tsx';
import { useTranslation } from 'react-i18next';
import { addErrorText, api, type Kind, type LibraryItem, type TvMonitor } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { diskMissingOf } from '../diskguards.ts';
import PosterCard from '../components/PosterCard.tsx';
import FollowDialog from '../components/FollowDialog.tsx';
import { showToast } from '../components/Toast.tsx';
import { ALL, RULE, UNKNOWN, languageMatches, languageOptions, ruleCodes, settleChoice, type LangOption } from '../langfilter.ts';
import { originalLanguageName } from '../languages.ts';

type Filter = 'all' | 'ready' | 'downloading' | 'waiting' | 'noSubs';
/** "ready" = something can be watched now (a whole movie, or at least some episodes of a show). */
const matches = (f: Filter, i: LibraryItem) =>
  f === 'all' ||
  (f === 'ready' && (i.status === 'downloaded' || i.status === 'partial')) ||
  // A title that can be watched while another version is on its way is in both lists.
  (f === 'downloading' && (i.status === 'downloading' || !!i.upgrading)) ||
  (f === 'waiting' && i.status === 'wanted') ||
  (f === 'noSubs' && !!i.noHebrewSubs);

type Sort = 'title' | 'rating' | 'released' | 'added';
const time = (d?: string | null) => (d ? Date.parse(d) || 0 : 0);
/** Ways to order the library, e.g. "what to watch next": best rated, newest release, newest arrival. */
const sorters: Record<Sort, (a: LibraryItem, b: LibraryItem) => number> = {
  title: (a, b) => a.title.localeCompare(b.title),
  rating: (a, b) => (b.imdbRating ?? -1) - (a.imdbRating ?? -1) || (b.imdbVotes ?? 0) - (a.imdbVotes ?? 0),
  released: (a, b) => time(b.releaseDate) - time(a.releaseDate) || b.year - a.year,
  added: (a, b) => time(b.addedAt) - time(a.addedAt),
};

const grid = 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6';

export default function MediaPage({ kind }: { kind: Kind }) {
  const { t, i18n } = useTranslation();
  // Tagged with its kind: the page stays mounted from Movies to TV, and a kept language choice must never be judged
  // against the other kind's list while the new one is on its way.
  const library = usePoll(async () => ({ kind, ...(await api.libraryPage(kind)) }), 30_000, [kind]);
  // What Core could not find out for this list just now: one quiet line each, above the list.
  const notKnown = library.data?.kind === kind && !library.error ? library.data.notKnown : [];
  const away = diskMissingOf(library.error);
  const data = library.data?.kind === kind ? library.data.items : null;
  // The rule's languages, from the settings the app already reads; a failed read only leaves that choice out.
  const settings = usePoll(() => api.settings(), 30_000);
  // The shows whose episode check found something not right (core/src/engines/episodecheck.ts): a small mark on each.
  const marks = usePoll(() => (kind === 'tv' ? api.episodeCheckMarks() : Promise.resolve({ ids: [] as number[] })), 5 * 60_000, [kind]);
  const notRight = new Set(marks.data?.ids ?? []);
  const excluded = ruleCodes(settings.data?.rules, kind);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<LibraryItem[] | null>(null);
  // A search on its way, or one that failed (then "No results" would be a lie).
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [again, setAgain] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [following, setFollowing] = useState<LibraryItem | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  // The original-language choice, kept for this visit only (sessionStorage): it stays while titles are opened and
  // removed, and a newly opened app shows the whole list.
  const readLang = () => {
    try {
      return sessionStorage.getItem(`cineharbor.lang.${kind}`);
    } catch {
      return null;
    }
  };
  // Held with its kind, so a render right after a move between Movies and TV never reads the other list's choice.
  const [picked, setPicked] = useState<{ kind: Kind; value: string | null }>(() => ({ kind, value: readLang() }));
  const lang = picked.kind === kind ? picked.value : readLang();
  const setLang = (v: string) => {
    setPicked({ kind, value: v });
    try {
      if (v === ALL) sessionStorage.removeItem(`cineharbor.lang.${kind}`);
      else sessionStorage.setItem(`cineharbor.lang.${kind}`, v);
    } catch {
      /* private mode: just not kept */
    }
  };
  // Judged only against a list that arrived (never while loading, never over a failed read).
  const settled = settleChoice(lang, library.error ? null : data, excluded);
  useEffect(() => {
    if (settled.clear) setLang(ALL);
  }, [settled.clear, kind]);
  const choice = settled.choice;
  const langOptions = data ? languageOptions(data, excluded, i18n.language) : null;
  const inLang = data ? data.filter((i) => languageMatches(choice, i, excluded)) : null;
  const visible = inLang ? inLang.filter((i) => matches(filter, i)) : null;
  // While the rule's choice is on (a mixed list of its languages) each card says its language; under "not known"
  // no card has one to say.
  const cardLanguage = (i: LibraryItem) =>
    (choice === RULE || choice === UNKNOWN) && i.originalLanguage ? originalLanguageName(i.originalLanguage, i18n.language) : undefined;
  const optionText = (o: LangOption) => {
    if (o.kind === 'lang') return t('media.lang.one', { language: o.name, n: o.n });
    return o.kind === 'all' ? t('media.lang.all') : t(o.kind === 'rule' ? 'media.lang.rule' : 'media.lang.unknown', { n: o.n });
  };
  const showAll = () => {
    setLang(ALL);
    setFilter('all');
  };
  const showAllButton = (
    <button className="text-accent underline" onClick={showAll}>
      {t('media.showAll')}
    </button>
  );
  const [sort, setSortState] = useState<Sort>(() => {
    try {
      return (localStorage.getItem(`cineharbor.sort.${kind}`) as Sort) || 'title';
    } catch {
      return 'title';
    }
  });
  useEffect(() => {
    try {
      setSortState((localStorage.getItem(`cineharbor.sort.${kind}`) as Sort) || 'title');
    } catch {
      setSortState('title');
    }
  }, [kind]);
  const setSort = (v: Sort) => {
    setSortState(v);
    try {
      localStorage.setItem(`cineharbor.sort.${kind}`, v);
    } catch {
      /* private mode: just not remembered */
    }
  };

  useEffect(() => {
    // ?q= opens the page searching (e.g. a link shared to the Android app).
    setQ(new URLSearchParams(window.location.search).get('q') ?? '');
    setResults(null);
  }, [kind]);

  // Debounced search.
  useEffect(() => {
    setSearchFailed(false);
    if (q.trim().length < 2) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    // A newer search cancels the one still waiting: hanging searches must not pile up and block the app.
    const ctl = new AbortController();
    const id = setTimeout(
      () =>
        api
          .search(kind, q, ctl.signal)
          .then((r) => {
            setResults(r);
            setSearching(false);
          })
          .catch(() => {
            if (ctl.signal.aborted) return;
            setSearchFailed(true);
            setSearching(false);
          }),
      400,
    );
    return () => {
      clearTimeout(id);
      ctl.abort();
    };
  }, [q, kind, again]);

  const key = (i: LibraryItem) => String(i.tmdbId ?? i.tvdbId ?? i.title);

  const add = async (item: LibraryItem, monitor?: TvMonitor) => {
    setBusy(key(item));
    try {
      const added = kind === 'movie' ? await api.addMovie(item.tmdbId!) : await api.addShow(item.tvdbId!, monitor!);
      setResults((r) => r?.map((x) => (key(x) === key(item) ? added : x)) ?? null);
      library.reload();
      showToast(t('media.added'), { error: false });
    } catch (e) {
      // The shared box (not a pill): a long sentence wraps inside it instead of being cut by round edges.
      showToast(addErrorText(t, e));
    } finally {
      setBusy(null);
      setFollowing(null);
    }
  };

  return (
    <section>
      {/* What Core knew a moment ago, while it asks again: said beside the heading, so no card moves for it. */}
      <div className="mb-4 flex items-baseline justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t(kind === 'movie' ? 'nav.movies' : 'nav.tv')}</h1>
        <StaleNote of={library.data?.kind === kind && !library.error ? library.data : null} className="text-end" />
      </div>
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t(kind === 'movie' ? 'media.searchMovies' : 'media.searchTv')}
        className="bg-panel border-line focus:border-accent mb-6 w-full rounded-xl border px-4 py-3 outline-none"
      />

      {searching && <p className="text-muted -mt-4 mb-4 text-sm">{t('media.searching')}</p>}
      {searchFailed ? (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <p className="text-red-400">{t('media.searchFailed')}</p>
          <button className="border-line hover:border-muted rounded-lg border px-3 py-1.5 text-sm" onClick={() => setAgain((n) => n + 1)}>
            {t('media.retry')}
          </button>
        </div>
      ) : results ? (
        <>
          <h2 className="mb-3 text-lg font-medium">{t('media.results')}</h2>
          {results.length === 0 ? (
            <p className="text-muted">{t('media.noResults')}</p>
          ) : (
            <div className={grid}>
              {results.map((r) => (
                <PosterCard
                  key={key(r)}
                  item={r}
                  busy={busy === key(r)}
                  onAction={() => (kind === 'tv' ? setFollowing(r) : add(r))}
                />
              ))}
            </div>
          )}
        </>
      ) : library.error ? (
        // The engines stopped because a library disk is not connected: that line, by its name, not "not running".
        <p className={away ? 'text-amber-300' : 'text-red-400'}>{away ? t(away.key, { name: away.name }) : t('media.enginesDown')}</p>
      ) : data && data.length === 0 ? (
        <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">{t(kind === 'movie' ? 'movies.empty' : 'tv.empty')}</div>
      ) : (
        <>
          {/* What Core could not find out just now, each in one quiet line; the list itself stays. */}
          {notKnown.includes('library') && <p className="text-muted mb-3 text-sm" data-not-known="library">{t('media.listFromBefore')}</p>}
          {notKnown.includes('downloads') && <p className="text-muted mb-3 text-sm" data-not-known="downloads">{t('media.downloadsUnknown')}</p>}
          {inLang && (
            <div className="bg-panel border-line mb-4 flex flex-wrap gap-1 rounded-xl border p-1">
              {(['all', 'ready', 'downloading', 'waiting', 'noSubs'] as const).map((f) => (
                <button key={f} onClick={() => setFilter(f)} className={`rounded-lg px-3 py-1.5 text-sm whitespace-nowrap ${filter === f ? 'bg-accent text-black' : 'text-muted'}`}>
                  {/* Counted within the chosen language: a number is what a tap on it shows. */}
                  {t(`media.filter.${f}`)} <bdi dir="ltr">({inLang.filter((i) => matches(f, i)).length})</bdi>
                </button>
              ))}
            </div>
          )}
          {data && (
            <div className="text-muted mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
              <label className="flex max-w-full min-w-0 items-center gap-2">
                {t('media.sort.label')}
                <select className="bg-panel border-line min-w-0 rounded-lg border px-2 py-1" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                  {(['title', 'rating', 'released', 'added'] as const).map((o) => (
                    <option key={o} value={o}>{t(`media.sort.${o}`)}</option>
                  ))}
                </select>
              </label>
              {langOptions && (
                // The select goes under its label when the chosen words do not fit beside it (English on a phone):
                // a closed select cut its count.
                <label className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                  <span className="shrink-0">{t('media.lang.label')}</span>
                  <select className="bg-panel border-line min-w-0 max-w-full rounded-lg border px-2 py-1" value={choice} onChange={(e) => setLang(e.target.value)}>
                    {langOptions.map((o) => (
                      <option key={o.value} value={o.value}>{optionText(o)}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
          {/* A filter that hides titles always says so, and offers the whole list back. */}
          {data && visible && choice !== ALL && (
            <p className="text-muted -mt-2 mb-4 flex flex-wrap items-center gap-x-3 text-sm">
              <span>{t('media.lang.shown', { shown: visible.length, total: data.length })}</span>
              {visible.length > 0 && showAllButton}
            </p>
          )}
          {(!data || !inLang || !visible) && library.late ? (
            // Eight seconds and no answer: words, not grey posters for ever. The page goes on asking.
            <p className="text-muted" data-slow>{t('common.slow')}</p>
          ) : !data || !inLang || !visible ? (
            // Still loading: grey posters, not an empty page under the search box.
            <div className={grid} aria-busy="true">
              {[0, 1, 2, 3, 4, 5].map((n) => (
                <div key={n} className="bg-panel border-line animate-pulse overflow-hidden rounded-xl border">
                  <div className="bg-line aspect-[2/3]" />
                  <div className="space-y-2 p-3">
                    <div className="bg-line h-3 w-3/4 rounded" />
                    <div className="bg-line h-3 w-1/3 rounded" />
                  </div>
                </div>
              ))}
            </div>
          ) : choice === RULE && inLang.length === 0 ? (
            // The end of the clean-up: nothing left in the languages the rule leaves out.
            <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">
              <p>{t('media.lang.ruleEmpty')}</p>
              <div className="mt-2">{showAllButton}</div>
            </div>
          ) : choice !== ALL && visible.length === 0 ? (
            <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">
              <p>{t('media.lang.noMatch')}</p>
              <div className="mt-2">{showAllButton}</div>
            </div>
          ) : visible.length === 0 ? (
            <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">
              <p>{t('media.filterEmpty', { filter: t(`media.filter.${filter}`) })}</p>
              <button className="text-accent mt-2 underline" onClick={() => setFilter('all')}>
                {t('media.showAll')}
              </button>
            </div>
          ) : (
            <div className={grid}>{visible.sort(sorters[sort]).map((i) => <PosterCard key={key(i)} item={i} language={cardLanguage(i)} notRight={kind === 'tv' && i.id != null && notRight.has(i.id)} />)}</div>
          )}
        </>
      )}

      {following && <FollowDialog item={following} onClose={() => setFollowing(null)} onConfirm={(m) => add(following, m)} />}
    </section>
  );
}
