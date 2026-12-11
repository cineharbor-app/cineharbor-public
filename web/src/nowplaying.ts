/**
 * What the mini player last read from GET /api/tvs/now, shared with the title's pages (their "Stop and remove…"
 * while the title plays), so no page asks home a second time. And a word to the pages after "stop and remove"
 * took one episode away, so the show's page shows it at once.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { Playing } from './stopremove.ts';

let last: Playing[] = [];
const listeners = new Set<() => void>();

/** Called by the mini player after each look that got an answer. */
export function setNowPlaying(list: Playing[]) {
  last = list;
  for (const f of listeners) f();
}

export function useNowPlaying(): Playing[] {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => last,
  );
}

const OPEN = 'cineharbor:open-player';

/**
 * The watch button of a title that plays now ("Playing now on <TV> — remote"): the mini player opens its controls for
 * that player (or the Apple TV's remote, as a tap on its strip does). `player`: null opens what the strip shows.
 */
export function openPlayer(player: string | null, o: { remote?: boolean } = {}) {
  window.dispatchEvent(new CustomEvent(OPEN, { detail: { player, remote: !!o.remote } }));
}

/** For the mini player: `open` runs for each such tap (`remote`: the device's remote itself, item 13). */
export function useOpenPlayer(open: (player: string | null, o?: { remote?: boolean }) => void) {
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ player: string | null; remote?: boolean }>).detail;
      open(d?.player ?? null, { remote: !!d?.remote });
    };
    window.addEventListener(OPEN, on);
    return () => window.removeEventListener(OPEN, on);
  }, [open]);
}

const CHANGED = 'cineharbor:library-changed';

/** A title of the library changed under the page (one of its episodes was removed). */
export function libraryChanged(kind: 'movie' | 'tv', id: number) {
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: { kind, id } }));
}

/** `reload` runs when this title changed under the page. */
export function useLibraryChanged(kind: 'movie' | 'tv', id: number | null | undefined, reload: () => void) {
  useEffect(() => {
    if (id == null) return;
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ kind: string; id: number }>).detail;
      if (d?.kind === kind && d.id === id) reload();
    };
    window.addEventListener(CHANGED, on);
    return () => window.removeEventListener(CHANGED, on);
  }, [kind, id, reload]);
}
