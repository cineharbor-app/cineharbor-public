/**
 * One request at a time for a page's repeated look, and when a placeholder must give way to words. No React, so
 * a test can run it (core/test/pollflight.test.ts).
 *
 * On Nov 15 an engine was silent and every look of Home (every 5 s) waited half a minute at home: each tick sent
 * one more request while the earlier ones were still out. A browser keeps only a few connections to one address
 * open, so the looks took them all, and everything else the page sent — other pages' lists, the mini player's
 * presses — waited in the browser behind them and went out together when the engine came back.
 */

/** A placeholder (grey cards, "Loading…") stays at most this long; then the page says in words that it is still waiting. */
export const PLACEHOLDER_MS = 8_000;

/** A request that has been out this long no longer holds the next look back (it may never come back). */
export const FLIGHT_GIVE_UP_MS = 30_000;

export function pollFlight(now: () => number = Date.now, giveUpMs = FLIGHT_GIVE_UP_MS) {
  let out: { n: number; at: number } | null = null;
  let sent = 0;
  return {
    /**
     * A look wants to go out. Null: the one before is still out, so this tick is skipped. Otherwise the function
     * to call when this look's answer (or failure) came.
     */
    start(): (() => void) | null {
      if (out && now() - out.at < giveUpMs) return null;
      const mine = ++sent;
      out = { n: mine, at: now() };
      return () => {
        // Only its own flight: a look given up on that comes back late must not free the one after it.
        if (out?.n === mine) out = null;
      };
    },
  };
}

/**
 * Whether a press of the mini player may be sent: a jump (seek, skip) only from a panel that read the position
 * within the last 15 seconds (as Core checks too). `age`: milliseconds since the panel's last good look.
 */
export const STALE_SEEK_MS = 15_000;
export const pressAllowed = (action: string, age: number) => !((action === 'seek' || action === 'skip') && age > STALE_SEEK_MS);

/** The presses that are sent at once or not at all (the same list as Core's). */
export const QUICK_PRESSES = ['play', 'pause', 'seek', 'skip', 'stop', 'subtitle', 'volume', 'mute'];

/**
 * How long the page waits for Core's answer to a quick press before it gives up (and cuts the request). Longer
 * than Core's own 3 seconds for handing the press over: Core's "not sent" reaches the page first.
 */
export const PRESS_LIMIT_MS = 6_000;

/**
 * Whether a title's page may offer anything that starts a download. Not while its downloads' part is not known
 * (`notKnown` holds 'downloads'): a film that IS downloading would be drawn "Not downloaded yet" with "Search now",
 * and a second release could be taken (twice the seeding duty on the private tracker).
 */
export const downloadsKnown = (x: { notKnown?: string[] } | null | undefined) => !x?.notKnown?.includes('downloads');

/** What a list answer could not find out, from the header Core sends with it (`x-cineharbor-not-known`). */
export const notKnownOf = (header: string | null | undefined): string[] => (header ?? '').split(',').map((x) => x.trim()).filter(Boolean);
