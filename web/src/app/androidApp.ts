/** Inside the CineHarbor Android app the page can talk to it (window.CineHarborApp). */
export interface AppBridge {
  version(): string;
  versionCode(): number;
  log(): string;
  device(): string;
  openExternal(url: string): void;
  /** Newer app builds: download and install the app update inside the app. */
  updateApp?(): void;
  /** 'silent': the update is downloaded and installs by itself when the app is in the background; 'tap': needs one tap (first time); '': none. */
  updateState?(): string;
  /**
   * Something plays on a TV (count): the app shows its "playing on TV" notification. Said again every 30 s
   * while something plays: the app starts the notification only when none runs on the page's address.
   */
  nowPlaying?(count: number): void;
  /**
   * Newer app builds: the page's requests keep failing. The app looks again at its address and, outside home,
   * at its sign-in, which can end while the page stays open (at most every 30 s). Older builds lack it.
   */
  lookAgain?(): void;
  /** Look for a newer app now (it then downloads quietly). */
  checkUpdates?(): void;
  setServers(lan: string | null, remote: string | null): void;
  /** Newer app builds: the phone's share sheet with this text ("Share" on a title's page). Older builds lack it. */
  share?(title: string, text: string): void;
  /**
   * App 1.8 and later: sound on the phone (core/src/tv/phonesound.ts). The app plays the sound of the play whose record
   * is `id` in its playback service, kept in step with the TV, until `phoneSoundStop` or the play ends.
   */
  phoneSoundStart?(id: string): void;
  phoneSoundStop?(): void;
  /** Jump the phone's sound to where the TV is now (the "Sync again" button). */
  phoneSoundResync?(): void;
  /** The record the app plays now ('' for none). */
  phoneSoundId?(): string;
}

export const appBridge = (): AppBridge | null => (window as unknown as { CineHarborApp?: AppBridge }).CineHarborApp ?? null;
export const inAndroidApp = () => /CineHarborApp\//.test(navigator.userAgent) || !!appBridge();

/** The app's log to CineHarbor now (also when sound on the phone ends or fails: the next report then carries it). */
export function sendAppLog(): Promise<unknown> {
  const b = appBridge();
  if (!b) return Promise.resolve();
  return fetch('/api/app/log', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device: b.device(), version: b.version(), log: b.log() }) }).catch(() => {});
}

/** Once per page load and every 10 minutes: the app's log to CineHarbor, and both home addresses to the app. */
export function startAppSync() {
  const b = appBridge();
  if (!b) return;
  const send = sendAppLog;
  void fetch('/api/app/setup')
    .then((r) => r.json() as Promise<{ lan: string | null; remote: string | null }>)
    .then((s) => b.setServers(s.lan, s.remote))
    .catch(() => {});
  void send();
  setInterval(send, 10 * 60_000);
}

/**
 * How long the mini player's look (`GET /api/tvs/now`) may take, its body included. Core's answer waits on Plex: the
 * players (cached 15 s) and the sessions, each given up by Core after 10 s, so 20 s at most on an ordinary look; with
 * `?volume=` the TV's volume on the connection Core keeps open adds 5 s. The outside address adds Cloudflare's hop
 * (well under a second; Cloudflare itself cuts at 100 s). What Core does once (a new title's details, a new connection
 * to a TV) can take longer, and can make one look miss, which alone shows nothing (two in a row do).
 */
export const LOOK_LIMIT_MS = 30_000;

/**
 * One look with a time limit: `{ data }` for an answer (data null when its body could not be read), null for no answer
 * (a failure, a status other than 2xx, or nothing within [limitMs]: a missed look). The look had no limit: a home
 * that takes the connection and never answers left it, and the loop that waits for it, hanging, so no missed look was
 * counted, the page never said the connection was lost, and the app was never asked to look again. It is also the
 * only thing that notices a load made into the page already open (CineHarbor's own reload after an update, a shared
 * link's search), which has no limit of its own. [doFetch] is for tests.
 */
export async function lookWithLimit<T>(url: string, limitMs = LOOK_LIMIT_MS, doFetch: typeof fetch = fetch): Promise<{ data: T | null } | null> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The limit ends the look even when the request does not heed the abort.
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve(null);
    }, limitMs);
  });
  const look = (async () => {
    const r = await doFetch(url, { signal: ctl.signal });
    if (!r.ok) return null;
    return { data: (await r.json().catch(() => null)) as T | null };
  })().catch(() => null);
  try {
    return await Promise.race([look, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** While the page's looks keep failing, it asks the app to look again this often. */
export const LOOK_AGAIN_MS = 30_000;

/**
 * Does the page ask the app to look again now (lookAgain)? From the second look in a row without an answer
 * ([missed]), and again every 30 s while they keep failing ([lastAsk]: when it last asked in this streak, null
 * when not yet; [now] on the same clock). It used to ask once per streak: a check the app dropped (it runs at most
 * every 30 s), or one that got no answer itself, left a page whose every request failed until the app was left
 * and opened again. An answer ends the streak, and the caller forgets the last ask with it. The app keeps its
 * own limit, so asking more often costs nothing.
 */
export function lookAgainDue(missed: number, lastAsk: number | null, now: number): boolean {
  return missed >= 2 && (lastAsk === null || now - lastAsk >= LOOK_AGAIN_MS);
}

/** Sound on the phone needs the app's own player: offered only inside an app that has it (1.8 and later). */
export const phoneSoundBridge = (): (AppBridge & Required<Pick<AppBridge, 'phoneSoundStart' | 'phoneSoundStop'>>) | null => {
  const b = appBridge();
  return b && typeof b.phoneSoundStart === 'function' && typeof b.phoneSoundStop === 'function' ? (b as never) : null;
};
