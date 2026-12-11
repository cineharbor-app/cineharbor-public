import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigationType } from 'react-router-dom';
import PageBoundary from './PageBoundary.tsx';
import { useTranslation } from 'react-i18next';
import type { Settings } from '../api.ts';
import VpnBadge from './VpnBadge.tsx';
import UpdateBanner from './UpdateBanner.tsx';
import AppUpdateBanner from './AppUpdateBanner.tsx';
import MiniPlayer from './MiniPlayer.tsx';
import { ConfirmHost } from './ConfirmDialog.tsx';
import { showToast, ToastHost } from './Toast.tsx';
import { UndoBar } from './UndoBar.tsx';
import { applyLanguage } from '../i18n/index.ts';
import { overlays } from '../overlayback.ts';
import { startsAtTop } from '../pagetop.ts';
import BottomBar from './BottomBar.tsx';
import Sheet, { SheetRow } from './Sheet.tsx';
import { FolderIcon, GearIcon, GlobeIcon, NotDownloadedIcon, PlaneIcon } from './icons.tsx';

const LINKS = [
  { to: '/', key: 'nav.home', icon: '⌂' },
  { to: '/watched', key: 'nav.watched', icon: '🕘' },
  { to: '/movies', key: 'nav.movies', icon: '🎬' },
  { to: '/tv', key: 'nav.tv', icon: '📺' },
  { to: '/skipped', key: 'nav.skipped', icon: '⏸' },
  { to: '/organize', key: 'nav.organize', icon: '🧹' },
  { to: '/offline', key: 'nav.flight', icon: '✈' },
  { to: '/settings', key: 'nav.settings', icon: '⚙' },
];

export default function Layout({ settings, update }: { settings: Settings; update: (p: Partial<Settings>) => Promise<void> | void }) {
  const { t, i18n } = useTranslation();
  const [switching, setSwitching] = useState(false);
  // The "More" sheet of the bar at the bottom of a phone: 0 while closed, else the number of this opening (its
  // key, so each opening is a new sheet with its own Back entry).
  const [more, setMore] = useState(0);
  const openings = useRef(0);
  // On a wide screen the menu is a column (on a phone, the bar at the bottom). The tab of the page one is on
  // stays in sight in it: on load, after a move to another page, and after a change of language. (When the
  // menu was a row on a phone, a change of language flipped its direction and sent it back to its start, so
  // that "Settings", at its far end, was gone from the screen.)
  const menu = useRef<HTMLElement>(null);
  const shownIn = useRef(i18n.language);
  const { pathname, key: entryKey } = useLocation();
  useEffect(() => {
    const flipped = shownIn.current !== i18n.language;
    shownIn.current = i18n.language;
    // After the browser has laid the row out (in its new direction, with the new words).
    const frame = requestAnimationFrame(() => {
      const row = menu.current;
      if (!row) return;
      const tab = row.querySelector<HTMLElement>('[aria-current="page"]');
      if (!tab) {
        // A page with no tab of its own: an offset kept from the other direction would leave the row shifted.
        if (flipped) row.scrollLeft = 0;
        return;
      }
      const r = row.getBoundingClientRect();
      const b = tab.getBoundingClientRect();
      // Only the menu itself is moved (never the page), and only when the tab is not wholly in sight: up or down,
      // when the window is too short for the column. Not drawn (a phone's width): nothing to move.
      if (!r.height) return;
      const top = b.top < r.top - 1 || b.bottom > r.bottom + 1 ? b.top + b.height / 2 - (r.top + r.height / 2) : 0;
      if (top) row.scrollBy({ top });
    });
    return () => cancelAnimationFrame(frame);
  }, [pathname, i18n.language]);
  // A question or the mini player's panel lives in this frame, not in the page: a change of page closes it
  // (a question is answered "no"), and its history entry, now under the new page's, is not gone back over.
  // Told of every move of the router (a new entry on the same page too), so the helper knows where it stands.
  useEffect(() => overlays().pageChanged(), [pathname, entryKey]);
  // A page reached by a move of the page itself (a link, a card, an item of the bar or of the side menu, a row of the
  // "More" sheet) is shown from its top: the page scrolls inside `body` and nothing else puts it back, so a new page
  // started where the page before was scrolled to. Before the new page is painted; Back and Forward are left to the
  // browser; the same path again moves nothing, and Settings' own scroll to a card (`#…`) comes later, as before.
  const move = useNavigationType();
  const shownPath = useRef(pathname);
  useLayoutEffect(() => {
    const from = shownPath.current;
    shownPath.current = pathname;
    if (!startsAtTop(move, from, pathname)) return;
    // Whatever scrolls: `body` today, the window if it ever does.
    document.body.scrollTop = 0;
    window.scrollTo(0, 0);
  }, [pathname, move]);
  // The page changes language at once (waiting for the Mac, seconds away from home, looked like a tap that
  // did nothing) and the choice is saved behind it; if saving fails, it goes back and says so.
  const switchLanguage = async () => {
    if (switching) return;
    const from = settings.language;
    const to = from === 'he' ? 'en' : 'he';
    applyLanguage(to);
    setSwitching(true);
    try {
      await update({ language: to });
    } catch {
      applyLanguage(from);
      showToast(t('common.languageFailed', { lng: from }));
    } finally {
      setSwitching(false);
    }
  };
  return (
    <div className="flex min-h-full flex-col md:flex-row">
      {/* On a wide screen the menu is a column that stays in sight while the page scrolls: it used to be as
          tall as the page, so on a long page the tabs were far above and the language button far below. */}
      <aside
        ref={menu}
        className="border-line bg-panel hidden shrink-0 items-center gap-1 overflow-x-auto border-b p-2 md:sticky md:top-0 md:flex md:h-dvh md:w-56 md:flex-col md:items-stretch md:self-start md:overflow-x-visible md:overflow-y-auto md:border-b-0 md:border-e md:p-4"
      >
        <div className="text-accent hidden px-3 pb-6 text-xl font-bold md:block">CineHarbor</div>
        {LINKS.map((l) => (
          <NavLink
            key={l.to}
            to={l.to}
            end={l.to === '/'}
            className={({ isActive }) =>
              `flex items-center gap-3 rounded-lg px-3 py-2 whitespace-nowrap ${isActive ? 'bg-accent/15 text-accent' : 'text-muted hover:text-white'}`
            }
          >
            <span aria-hidden>{l.icon}</span>
            {t(l.key)}
          </NavLink>
        ))}
        <button
          className="text-muted hover:text-white ms-auto px-3 py-2 text-sm disabled:opacity-60 md:ms-0 md:mt-auto md:text-start"
          disabled={switching}
          onClick={() => void switchLanguage()}
        >
          {t('common.language')}
        </button>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <UpdateBanner />
        <AppUpdateBanner />
        {settings.vpn.provider === 'none' ? (
          <VpnBadge />
        ) : (
          <div className="flex justify-end px-4 pt-3 md:px-8">
            <VpnBadge />
          </div>
        )}
        {/* Room at the end of every page for what is used at the bottom (the bar, the mini player): its last line
            can always be scrolled into sight. */}
        <main className="flex-1 p-4 pb-[calc(var(--bottom-used)+1rem)] md:p-8 md:pb-[calc(var(--bottom-used)+2rem)]">
          <PageBoundary key={pathname}>
            <Outlet />
          </PageBoundary>
        </main>
        <MiniPlayer />
        <BottomBar moreOpen={more > 0} onMore={() => more || setMore(++openings.current)} />
        {more > 0 && (
          <Sheet key={more} id="more" title={t('nav.more')} onClose={() => setMore(0)}>
            <SheetRow to="/skipped" icon={<NotDownloadedIcon />}>
              {t('nav.skipped')}
            </SheetRow>
            <SheetRow to="/organize" icon={<FolderIcon />}>
              {t('nav.organize')}
            </SheetRow>
            <SheetRow to="/offline" icon={<PlaneIcon />}>
              {t('nav.flight')}
            </SheetRow>
            <SheetRow to="/settings" icon={<GearIcon />}>
              {t('nav.settings')}
            </SheetRow>
            {/* The other language's name, as the button of a wide screen says it; it switches and closes the sheet. */}
            <SheetRow
              icon={<GlobeIcon />}
              disabled={switching}
              onPress={(sheet) => {
                sheet.close();
                void switchLanguage();
              }}
            >
              <span dir="auto">{t('common.language')}</span>
            </SheetRow>
          </Sheet>
        )}
        <ConfirmHost />
        <ToastHost />
        <UndoBar />
      </div>
    </div>
  );
}
