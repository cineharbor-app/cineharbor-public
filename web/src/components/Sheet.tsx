import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { overlays, type Overlay } from '../overlayback.ts';
import { focusBackTo, pageScrollLock, rowHere, rowPress, sheetTakes } from '../sheet.ts';

/**
 * One lock for the page's scroll, shared by every sheet and by the mini player's open controls (counted: see
 * sheet.ts), so one that closes never frees the page under another still open.
 */
export const lockScroll = pageScrollLock(document.body.style);

type SheetApi = {
  /** Past the first 400 ms: a tap or an Enter counts. */
  takes(): boolean;
  /** Close, staying on this page (Back's entry given up, the focus back to what opened the sheet). */
  close(): void;
  /** Leave for another page, through the helper's one way of leaving (overlayback.ts `leave`). */
  go(to: string): void;
};
const SheetContext = createContext<SheetApi | null>(null);

/**
 * A list of actions that slides up: at the bottom of a phone, a centred box from `sm` up. Drawn by whoever
 * opens it, mounted while open (give it a new `key` for each opening, so an opening is always a new sheet).
 *
 * It takes its Back entry from the helper (`overlays()`): the phone's Back closes it, Escape closes it when it is
 * on top, a tap on the dimmed part closes it, and a change of page closes it (the helper tells it so). The whole
 * layer, the dimmed part included, is the modal dialog and carries the mark that stops a title page's swipe
 * back. The focus goes to the sheet itself when it opens (never to a row: a held Enter would press it) and back
 * to what opened it when it closes on the same page. The page behind does not scroll. For the first 400 ms the
 * rows and the dimmed part take no tap and no Enter: a double tap on what opened it neither presses a row nor
 * closes it. Its first line is a name in plain words; one line under it can say that an action failed (`note`).
 */
export default function Sheet({ id, title, note, onClose, children }: { id: string; title: string; note?: ReactNode; onClose: () => void; children: ReactNode }) {
  const titleId = useId();
  const nav = useNavigate();
  const opened = useRef(performance.now());
  // What had the focus when the sheet was drawn: the button that opened it.
  const opener = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const panel = useRef<HTMLDivElement>(null);
  const entry = useRef<Overlay | null>(null);
  const mounted = useRef(false);
  const closed = useRef(onClose);
  closed.current = onClose;

  const finish = (how: 'closed' | 'left') => {
    closed.current();
    if (how === 'closed') focusBackTo(opener.current, 'closed')?.focus();
  };
  const api: SheetApi = {
    takes: () => sheetTakes(opened.current, performance.now()),
    close: () => {
      const o = entry.current;
      entry.current = null;
      o?.close();
      finish('closed');
    },
    go: (to) => {
      const o = entry.current;
      entry.current = null;
      overlays().leave((replace) => nav(to, { replace }), o);
      finish('left');
    },
  };
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    mounted.current = true;
    // Held in a ref: the development double run of this effect neither pushes twice nor goes back.
    if (!entry.current) {
      const o: Overlay = overlays().open(
        id,
        () => {
          if (entry.current === o) entry.current = null;
          finish('closed');
        },
        () => {
          if (entry.current === o) entry.current = null;
          finish('left');
        },
      );
      entry.current = o;
    }
    panel.current?.focus();
    const unlock = lockScroll();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && overlays().escape(e, entry.current) && apiRef.current.close();
    window.addEventListener('keydown', onKey);
    return () => {
      mounted.current = false;
      window.removeEventListener('keydown', onKey);
      unlock();
      // Gone without a close (whoever drew it went away): its entry must not stay open, or a dead sheet would
      // take the next Escape and the next Back. Not in the development double run, which mounts it again at once.
      queueMicrotask(() => {
        if (mounted.current || !entry.current) return;
        const o = entry.current;
        entry.current = null;
        o.close();
      });
    };
  }, []);

  return (
    <SheetContext.Provider value={api}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-noswipe
        className="fixed inset-0 z-[55] flex items-end justify-center bg-black/60 sm:items-center sm:p-4"
        onClick={() => api.takes() && api.close()}
      >
        <div
          ref={panel}
          tabIndex={-1}
          className="bg-panel border-line max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border outline-none sm:rounded-2xl"
          style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="border-line border-b px-4 py-3">
            <h2 id={titleId} className="font-semibold whitespace-pre-wrap">
              {title}
            </h2>
            {note && (
              <p role="status" className="mt-1 text-sm text-amber-300">
                {note}
              </p>
            )}
          </div>
          <ul className="py-1">{children}</ul>
        </div>
      </div>
    </SheetContext.Provider>
  );
}

/** Closes the sheet it is used in, staying on the page (for a sheet whose content is not a list of rows). */
export function useSheetClose(): () => void {
  const sheet = useContext(SheetContext);
  return () => sheet?.close();
}

/**
 * One row of a sheet: at least 48 px tall, in words. `to` leaves for that page (the sheet's entry is given up
 * and the page takes its place), or, when that page is the one on the screen, is marked and only closes the
 * sheet (`rowPress`); `onPress` acts and decides itself whether the sheet closes.
 */
export function SheetRow({ to, onPress, icon, danger, disabled, children }: { to?: string; onPress?: (sheet: { close(): void }) => void; icon?: ReactNode; danger?: boolean; disabled?: boolean; children: ReactNode }) {
  const sheet = useContext(SheetContext);
  const { pathname } = useLocation();
  const current = to !== undefined && rowHere(pathname, to);
  return (
    <li>
      <button
        className={`flex min-h-12 w-full items-center gap-3 px-4 py-3 text-start hover:bg-white/5 disabled:opacity-50 ${danger ? 'text-red-300' : current ? 'text-accent' : ''}`}
        aria-current={current ? 'page' : undefined}
        disabled={disabled}
        onClick={() => {
          if (!sheet?.takes()) return;
          const press = rowPress(pathname, to);
          if (press === 'close') sheet.close();
          else if (press === 'go') sheet.go(to!);
          else onPress?.(sheet);
        }}
      >
        {icon && (
          <span className={`inline-flex shrink-0 ${current ? '' : 'text-muted'}`} aria-hidden>
            {icon}
          </span>
        )}
        <span className="min-w-0 flex-1">{children}</span>
      </button>
    </li>
  );
}
