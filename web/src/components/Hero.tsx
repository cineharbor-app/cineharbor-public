import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

/** Big backdrop header shared by movie and show pages. */
export default function Hero({ backdrop, poster, title, meta, facts, rating, imdbUrl, votes, children, backTo = '/', note }: {
  backdrop: string | null;
  poster: string | null;
  title: string;
  meta: React.ReactNode;
  /** Where it was made, its language, who made it (`factParts`); none known, no line. */
  facts?: string[];
  rating: number | null;
  imdbUrl: string | null;
  votes: number | null;
  children?: React.ReactNode;
  /** Where Back goes when this page was opened directly (from Telegram, a bookmark…). */
  backTo?: string;
  /** A quiet line across from Back ("Updating…"): in the room above the title, so nothing below moves for it. */
  note?: React.ReactNode;
}) {
  return (
    <div className="relative -mx-4 -mt-4 mb-6 overflow-hidden md:-mx-8 md:-mt-8">
      {backdrop && <img src={backdrop} alt="" className="absolute inset-0 h-full w-full object-cover opacity-40" />}
      <div className="from-bg via-bg/80 absolute inset-0 bg-gradient-to-t to-transparent" />
      {/* Room above for the Back button, so a long title never runs under it (also without a poster). */}
      <div className="relative flex flex-col gap-5 px-4 pt-14 pb-6 sm:flex-row sm:items-end sm:pt-16 md:px-8 md:pt-20">
        <BackButton backTo={backTo} className="absolute start-4 top-4 z-10 md:start-8" />
        {note && <div className="absolute end-4 top-5 z-10 max-w-[55%] text-end leading-tight md:end-8">{note}</div>}
        {poster && <img src={poster} alt="" className="w-36 shrink-0 rounded-xl shadow-2xl sm:w-48" />}
        <div className="min-w-0 space-y-3">
          <h1 className="text-3xl font-bold break-words md:text-4xl">{title}</h1>
          <p className="text-muted text-sm">{meta}</p>
          {facts && facts.length > 0 && <p className="text-muted -mt-2 text-sm">{metaLine(facts)}</p>}
          {rating != null && (
            <a href={imdbUrl ?? undefined} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded bg-[#f5c518] px-2 py-1 text-sm font-bold text-black">
              IMDb <bdi dir="ltr">{rating.toFixed(1)}</bdi>
              {votes ? <span className="text-xs font-normal">(<bdi dir="ltr">{votes.toLocaleString()}</bdi>)</span> : null}
            </a>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * "2018 · Canal+ · ממשיכה": each part isolated (<bdi>), so an English name's own signs stay with it in a Hebrew
 * line (a joined string showed "+Canal").
 */
export function metaLine(parts: (string | number | null | undefined | false)[]): React.ReactNode {
  const shown = parts.filter((p): p is string | number => p !== null && p !== undefined && p !== false && p !== '');
  return shown.map((p, i) => (
    <span key={i}>
      {i > 0 && ' · '}
      <bdi>{p}</bdi>
    </span>
  ));
}

/** The round Back button of the title pages; also shown while a page cannot load, so there is always a way out. */
export function BackButton({ backTo, className = '' }: { backTo: string; className?: string }) {
  const nav = useNavigate();
  const { t } = useTranslation();
  // Back within the app when there is somewhere to go back to, else to the list.
  const back = () => ((window.history.state as { idx?: number } | null)?.idx ? nav(-1) : nav(backTo));
  useSwipeBack(back);
  return (
    <button
      className={`inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-black/60 px-3.5 py-1.5 text-sm font-medium text-white shadow-lg backdrop-blur-sm hover:bg-black/75 ${className}`}
      onClick={back}
    >
      <span className="inline-block rtl:rotate-180">←</span> {t('detail.back')}
    </button>
  );
}

/**
 * Swipe back (like iOS / Android apps): a mostly horizontal swipe of at least 80px toward the reading
 * direction's "back" (right in English, left in Hebrew). Ignored inside rows that scroll sideways.
 */
function useSwipeBack(onBack: () => void) {
  const cb = useRef(onBack);
  cb.current = onBack;
  useEffect(() => {
    let x = 0;
    let y = 0;
    let t0 = 0;
    let on = false;
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1) return (on = false);
      const el = e.target as HTMLElement;
      // Not over a dialog (subtitles, a question): a swipe there left the page under it.
      on = !el.closest('input, textarea, select, [data-noswipe], [aria-modal], .overflow-x-auto, .overflow-auto, .overflow-y-auto');
      x = e.touches[0].clientX;
      y = e.touches[0].clientY;
      t0 = Date.now();
    };
    const end = (e: TouchEvent) => {
      if (!on) return;
      on = false;
      const dx = e.changedTouches[0].clientX - x;
      const dy = e.changedTouches[0].clientY - y;
      const rtl = document.documentElement.dir === 'rtl';
      if (Date.now() - t0 < 700 && Math.abs(dx) > 80 && Math.abs(dx) > 2 * Math.abs(dy) && (rtl ? dx < 0 : dx > 0)) cb.current();
    };
    document.addEventListener('touchstart', start, { passive: true });
    document.addEventListener('touchend', end, { passive: true });
    return () => {
      document.removeEventListener('touchstart', start);
      document.removeEventListener('touchend', end);
    };
  }, []);
}
