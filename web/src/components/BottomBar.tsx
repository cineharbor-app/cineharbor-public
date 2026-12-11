import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { barItem, measureView, takesTyping, type BarItem, type ViewMeasure } from '../bottombar.ts';
import { ClockIcon, HomeIcon, MoreIcon, MoviesIcon, TvIcon } from './icons.tsx';

const LINKS: { item: BarItem; to: string; key: string; icon: ReactNode }[] = [
  { item: 'home', to: '/', key: 'nav.home', icon: <HomeIcon /> },
  { item: 'movies', to: '/movies', key: 'nav.movies', icon: <MoviesIcon /> },
  { item: 'tv', to: '/tv', key: 'nav.tv', icon: <TvIcon /> },
  { item: 'watched', to: '/watched', key: 'nav.watched', icon: <ClockIcon /> },
];

/**
 * The menu of a phone: a fixed bar at the bottom with five items that never move, each a drawn icon over its
 * word (a word may take two lines, none is cut). Under 768 px only, by CSS (`md:hidden`): a turn of the phone
 * or a split screen follows it without the page being told. The item of the page one is on is marked
 * (`aria-current`); a page that lives under "More" marks "More". It hides while the owner types (the keyboard).
 *
 * Its height is said once, in CSS (`--bar-height` in index.css); while it is drawn and the keyboard is down it
 * is counted in the one number of what is used at the bottom of the screen (`--bottom-used`), by which the
 * mini player, Organize's own bar, the toast and the end of every page are placed.
 */
export default function BottomBar({ moreOpen, onMore }: { moreOpen: boolean; onMore: () => void }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const current = barItem(pathname);
  const keyboard = useKeyboardUp();
  // Its share of the bottom: on the root, while it is drawn (the setup wizard and the "cannot reach home" screen
  // have no frame, so no bar and no share), and none while the keyboard is up.
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-bottom-bar', '');
    return () => root.removeAttribute('data-bottom-bar');
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute('data-keyboard', keyboard);
    return () => root.removeAttribute('data-keyboard');
  }, [keyboard]);
  // From the top: the icons stay on one line when a word takes two.
  const look = (on: boolean) =>
    `flex h-full w-full flex-col items-center justify-start gap-1 px-0.5 pt-1.5 text-center text-[11px] leading-[13px] break-words ${on ? 'text-accent' : 'text-muted hover:text-white'}`;
  // The icon of the marked item sits on a soft pill: seen at a glance, calm.
  const mark = (on: boolean, icon: ReactNode) => <span className={`inline-flex rounded-full px-3 py-0.5 ${on ? 'bg-accent/15' : ''}`}>{icon}</span>;
  return (
    <nav
      aria-label={t('nav.menu')}
      data-bar
      // A thumb sliding along the bar is not a swipe back (Hero.tsx's useSwipeBack leaves alone what starts here).
      data-noswipe
      hidden={keyboard}
      className="bg-panel border-line fixed inset-x-0 bottom-0 z-30 border-t md:hidden"
      style={{ height: 'var(--bar-height)', paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <ul className="grid h-full grid-cols-5">
        {LINKS.map((l) => (
          <li key={l.item} className="min-w-0">
            <Link to={l.to} aria-current={current === l.item ? 'page' : undefined} className={look(current === l.item)}>
              {mark(current === l.item, l.icon)}
              <span className="max-w-full">{t(l.key)}</span>
            </Link>
          </li>
        ))}
        <li className="min-w-0">
          <button
            aria-current={current === 'more' ? 'page' : undefined}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            className={look(current === 'more')}
            onClick={onMore}
          >
            {mark(current === 'more', <MoreIcon />)}
            <span className="max-w-full">{t('nav.more')}</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}

/**
 * Is the keyboard up? The visible part much shorter than the window was AND the focus in something that takes
 * typing (`measureView`, `takesTyping`), looked at again on every resize and every move of the focus. The visible
 * height is taken without a pinch's zoom (`height * scale`), so zooming in is not read as a keyboard.
 */
function useKeyboardUp() {
  const [up, setUp] = useState(false);
  useEffect(() => {
    let measure: ViewMeasure | null = null;
    const look = (shownAgain = false) => {
      const vv = window.visualViewport;
      const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const r = measureView(measure, window.innerWidth, vv ? vv.height * vv.scale : window.innerHeight, shownAgain, takesTyping(focused));
      measure = r.measure;
      setUp(r.keyboard);
    };
    const onResize = () => look();
    const onShow = () => !document.hidden && look(true);
    look(true);
    window.visualViewport?.addEventListener('resize', onResize);
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onShow);
    // The focus into a field or out of it (to a button, or to nothing) while the height stays.
    document.addEventListener('focusin', onResize);
    document.addEventListener('focusout', onResize);
    return () => {
      window.visualViewport?.removeEventListener('resize', onResize);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onShow);
      document.removeEventListener('focusin', onResize);
      document.removeEventListener('focusout', onResize);
    };
  }, []);
  return up;
}
