import { siteIndexer } from './sites/index.ts';
/**
 * "Share" on a title's page (a film, an episode): Core's text (the title, then the magnet) to the phone's share sheet.
 * Plain functions with plain tests (core/test/sharemagnet.test.ts); the button is components/ShareButton.tsx.
 */
import type { ShareAnswer } from './api.ts';

/** What the page can share through: the Android app's own share (newer app builds), the browser's, or the clipboard. */
export interface ShareEnv {
  app?: { share?(title: string, text: string): void } | null;
  share?: ((data: { title?: string; text?: string }) => Promise<void>) | undefined;
  copy?: ((text: string) => Promise<void>) | undefined;
}

export type ShareOutcome = 'shared' | 'copied' | 'cancelled' | 'failed';

/**
 * Hands the text on, the best way there is. The Android app's WebView has no share sheet of its own (navigator.share is
 * missing there), so the app's bridge is asked first; an older app without it, or a browser without a share sheet,
 * copies the text instead (and the page says so). Closing the share sheet is no failure.
 */
export async function shareOut(title: string, text: string, env: ShareEnv): Promise<ShareOutcome> {
  if (env.app?.share) {
    try {
      env.app.share(title, text);
      return 'shared';
    } catch {
      // The bridge refused (a page on another address): try the next way.
    }
  }
  if (env.share) {
    try {
      await env.share({ title, text });
      return 'shared';
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'AbortError') return 'cancelled';
    }
  }
  if (env.copy) {
    try {
      await env.copy(text);
      return 'copied';
    } catch {
      return 'failed';
    }
  }
  return 'failed';
}

/** What the page says after a tap: why nothing was shared (Core's answer), or how it was shared. Null: nothing to say. */
export function shareSaid(a: ShareAnswer | null, outcome?: ShareOutcome): { key: string; error: boolean } | null {
  if (!a) return { key: 'share.failed', error: true };
  if (!a.ok) return { key: `share.${a.why}`, error: a.why !== 'gone' };
  if (outcome === 'copied') return { key: 'share.copied', error: false };
  if (outcome === 'failed') return { key: 'share.failed', error: true };
  return null;
}

/** "Share" is not offered for a download known to be from a private site (it would only say it cannot be shared). */
export const shareOffered = (o: { indexer?: string | null; privateSite?: boolean | null }) => !(o.privateSite === true || siteIndexer(o.indexer ?? ''));
