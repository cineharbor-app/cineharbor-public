import type { FastifyInstance } from 'fastify';
import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { PORT, VERSION } from '../config.ts';
import { UPDATES_URL } from '../updater/updater.ts';
import { lanAddress, macEthernetAddress } from '../tv/tvs.ts';

export interface AppLogEntry { at: string; kind: string; msg: string }
export interface AppDevice { device: string; version: string; at: string; entries: AppLogEntry[] }

/** The Android app: how it finds this home, its latest version, and its own log. */
export async function appRoutes(app: FastifyInstance, opts: { secrets: SecretsStore; state: StateStore; now?: () => number }) {
  const { secrets, state } = opts;
  const now = opts.now ?? Date.now;

  /**
   * Sign-in hand-off for the Android app. Outside home Cloudflare asks who you are, and Google refuses
   * to sign in inside an app — so the app opens this page in the browser. Reaching it means the browser
   * is signed in (Cloudflare let the request through); the page hands that sign-in to the app
   * (cineharbor://auth), which keeps it the way the browser does.
   */
  app.get('/app-login', async (req, reply) => {
    const cookie = req.headers.cookie ?? '';
    const header = String(req.headers['cf-access-jwt-assertion'] ?? '');
    const t = /(?:^|;\s*)CF_Authorization=([A-Za-z0-9._-]{20,8000})/.exec(cookie)?.[1] ?? (/^[A-Za-z0-9._-]{20,8000}$/.test(header) ? header : null);
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').type('text/html; charset=utf-8');
    const page = (body: string, script = '') =>
      `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CineHarbor</title>` +
      `<style>body{background:#0b0f17;color:#e5e7eb;font-family:system-ui,sans-serif;text-align:center;padding:48px 20px}a{display:inline-block;margin-top:24px;background:#f5b301;color:#000;padding:14px 24px;border-radius:12px;text-decoration:none;font-weight:600}p{color:#9ca3af}</style></head><body>${body}${script}</body></html>`;
    if (!t) return page('<h2>CineHarbor</h2><p>פתח את הדף הזה דרך כתובת הבית (מחוץ לבית).<br>Open this page through the home address.</p>');
    const intent = `intent://auth?t=${t}#Intent;scheme=cineharbor;package=app.cineharbor.android;end`;
    return page(
      `<h2>✓ מחובר · Signed in</h2><p>חוזרים לאפליקציה… · Back to the app…</p><a id="go" href="${intent}">פתח את האפליקציה · Open the app</a>`,
      `<script>setTimeout(function(){location.href=document.getElementById('go').href},300)</script>`,
    );
  });

  /** Both addresses: at home straight to the Mac, outside through the home address. */
  app.get('/api/app/setup', async () => {
    const ip = (await macEthernetAddress()) ?? lanAddress();
    const domain = state.get<string>('remote.domain') ?? process.env.CINEHARBOR_DOMAIN ?? null;
    const remote = domain && secrets.get().tunnelToken ? `https://home.${domain}` : null;
    return { lan: ip ? `http://${ip}:${PORT}` : null, remote };
  });

  // The release publishes the Mac's version first and the Android app after it: a Core that updated itself and
  // started at once can ask before the new app is there. So in its first half hour an answer is kept two minutes
  // (and the page is told to look again soon), later ten. A page that became visible again, or saw Core's version
  // change, asks `fresh`: the update server is asked again unless it was asked a moment ago (two pages at once).
  const startedAt = now();
  const YOUNG_MS = 30 * 60_000;
  let cache: { at: number; data: Record<string, unknown> } | null = null;
  /** The newest Android app (published with the releases), or available: false. */
  app.get<{ Querystring: { fresh?: string } }>('/api/app/android', async (req) => {
    const t = now();
    const young = t - startedAt < YOUNG_MS;
    const keep = req.query?.fresh ? 20_000 : young ? 2 * 60_000 : 10 * 60_000;
    const say = (data: Record<string, unknown>) => ({ ...data, core: VERSION, ...(young ? { checkAgainSoon: true } : {}) });
    if (cache && t - cache.at < keep && t >= cache.at) return say(cache.data);
    // A new address every time and no stored copy: a cache on the way must never hand back an answer from before the
    // new app was published (the address used to stay the same for ten minutes).
    const r = await fetch(`${UPDATES_URL}/android/manifest.json?x=${t}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const data = r?.ok ? { available: true, ...((await r.json()) as object) } : { available: false };
    cache = { at: t, data };
    return say(data);
  });

  /** The app's own log (start, connection, errors), kept per phone for the system log. */
  app.post<{ Body: { device?: string; version?: string; log?: string } }>('/api/app/log', async (req) => {
    const b = req.body ?? {};
    let entries: AppLogEntry[] = [];
    try {
      entries = (JSON.parse(b.log ?? '[]') as AppLogEntry[]).slice(-100);
    } catch {
      /* not JSON: keep nothing */
    }
    const device = String(b.device ?? 'Android').slice(0, 80);
    const all = state.get<Record<string, AppDevice>>('app.logs') ?? {};
    all[device] = { device, version: String(b.version ?? '?').slice(0, 20), at: new Date().toISOString(), entries };
    // At most 10 phones/tablets.
    const keep = Object.values(all).sort((a, z) => z.at.localeCompare(a.at)).slice(0, 10);
    state.set('app.logs', Object.fromEntries(keep.map((d) => [d.device, d])));
    // The home address the app came on (a plain address at home, never the outside one): the move to a new Mac's
    // address check passes once the app follows the Mac's new address (system/movechecks.ts).
    const host = String(req.hostname ?? '').replace(/:\d+$/, '');
    if (/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(\.\d+)?$/.test(host)) state.set('app.lanSeen', { host, at: Date.now() });
    return { ok: true };
  });
}
