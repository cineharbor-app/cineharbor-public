import { useTranslation } from 'react-i18next';
import { useHebrewContent } from '../content.tsx';
import { Link } from 'react-router-dom';
import type { LibraryItem } from '../api.ts';
import { useCardClick } from '../hooks.ts';

/** `language`: the title's original language by name, said on its own line (the lists, while a mixed choice is on). */
/** `notRight`: "Check every episode" found something not right in the show (the TV Shows list's small mark). */
export default function PosterCard({ item, onAction, busy, language, notRight }: { item: LibraryItem; onAction?: () => void; busy?: boolean; language?: string; notRight?: boolean }) {
  const { t, i18n } = useTranslation();
  const he = useHebrewContent();
  const title = (he && item.titleHe) || item.title;
  const overview = (he && item.overviewHe) || item.overview;
  // "unknown" without an id: the library could not say whether it has this title. The card then links
  // nowhere and offers nothing (the preview would offer Download on a guess); the next search asks again.
  const unsure = item.status === 'unknown' && !item.inLibrary;
  const href =
    item.inLibrary && item.id
      ? `/${item.kind === 'movie' ? 'movies' : 'tv'}/${item.id}`
      : item.tmdbId && !unsure
        ? `/preview/${item.kind}/${item.tmdbId}`
        : null;
  const card = useCardClick(href);
  return (
    <article {...card} className="bg-panel border-line group flex flex-col overflow-hidden rounded-xl border transition hover:border-white/30">
      <Wrap href={href}>
      <div className="bg-line relative aspect-[2/3]">
        {item.poster ? (
          <img src={item.poster} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <div className="text-muted flex h-full items-center justify-center p-4 text-center text-sm">{title}</div>
        )}
        {item.imdbRating ? (
          <a
            href={item.imdbUrl ?? undefined}
            target="_blank"
            rel="noreferrer"
            className="absolute start-2 top-2 rounded bg-[#f5c518] px-1.5 py-0.5 text-xs font-bold text-black"
            title={item.imdbVotes ? `${item.imdbVotes.toLocaleString()} votes` : undefined}
          >
            {t('media.imdb')} <bdi dir="ltr">{item.imdbRating.toFixed(1)}</bdi>
          </a>
        ) : null}
        {item.inLibrary && <StatusBadge item={item} />}
      </div>
      </Wrap>
      <div className="flex flex-1 flex-col gap-1 p-3">
        <h3 dir="auto" className="line-clamp-2 text-start leading-tight font-medium" title={item.title}>
          {href ? <Link to={href}>{title}</Link> : title}
        </h3>
        <p className="text-muted text-xs">
          {item.year || ''}
          {/* Isolated: a network's own punctuation ("Canal+") stays on its side inside Hebrew. */}
          {item.network ? (
            <>
              {' · '}
              <bdi>{item.network}</bdi>
            </>
          ) : null}
        </p>
        {language && <p className="text-muted text-xs">{language}</p>}
        {notRight && <p data-not-right className="text-xs text-amber-300">⚠ {t('epcheck.mark')}</p>}
        <p dir="auto" className="text-muted line-clamp-3 text-start text-xs">{overview}</p>
        <div className="mt-auto pt-2">
          {item.inLibrary ? (
            href ? (
              <Link to={href} className="text-accent text-xs">
                {/* An LTR isolate, then flipped for Hebrew: points forward in both languages, whatever the browser mirrors. */}
                {t('media.inLibrary')} <bdi dir="ltr" className="inline-block rtl:rotate-180">›</bdi>
              </Link>
            ) : null
          ) : unsure ? (
            <p className="text-muted text-xs">{t('media.libraryUnsure')}</p>
          ) : onAction ? (
            <button
              onClick={onAction}
              disabled={busy}
              className="bg-accent w-full rounded-lg py-1.5 text-sm font-medium text-black disabled:opacity-50"
            >
              {item.kind === 'tv' ? t('media.follow') : t('media.download')}
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function StatusBadge({ item }: { item: LibraryItem }) {
  const { t } = useTranslation();
  const style: Record<string, string> = {
    downloaded: 'bg-green-500 text-black',
    partial: 'bg-sky-500 text-black',
    downloading: 'bg-accent text-black',
    wanted: 'bg-black/70 text-white',
  };
  // In the library with another version on its way: the mark stays the green one of a title that can be watched,
  // and an arrow with that download's percent stands after it (the words are the mark's title).
  const pct = Math.round((item.progress ?? 0) * 100);
  const coming = item.status === 'downloaded' && item.upgrading ? t('libStatus.upgrading', { p: pct }) : undefined;
  const text =
    item.status === 'downloaded'
      ? `✓ ${item.quality ?? t('libStatus.downloaded')}${coming ? ` ⬇ ${pct}%` : ''}`
      : t(`libStatus.${item.status}`, { have: item.episodes?.have ?? 0, total: item.episodes?.total ?? 0, p: Math.round((item.progress ?? 0) * 100) });
  if (!text) return null;
  return (
    <span className={`absolute inset-x-2 bottom-2 truncate rounded px-1.5 py-0.5 text-center text-[11px] font-semibold ${style[item.status] ?? ''}`} dir="auto" title={coming}>
      {text}
    </span>
  );
}

/** Defined outside the card so React doesn't remount the poster on every render. */
function Wrap({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href ? (
    <Link to={href} className="block">
      {children}
    </Link>
  ) : (
    <>{children}</>
  );
}
