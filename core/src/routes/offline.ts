import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { rangeOf, type OfflineCopies, type OptimizeAnswer } from '../offline/offline.ts';

/** The phone's own id (the Android app makes it once and keeps it): which list is asked about. */
export const DEVICE_HEADER = 'x-cineharbor-device';
const DEVICE_FORM = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_FORM = /^\d{1,12}$/;
/** One ask at most this many titles: a whole season of the longest daily show fits (the page says it plainly above). */
export const ASK_MAX = 200;

export interface Choice {
  kind: 'movie' | 'episode';
  ratingKey: string;
  title: string;
  season?: number;
  episode?: number;
  durationSec: number;
  watched: boolean;
}

/**
 * Offline copies for a flight (offline/offline.ts): the list of the asking phone, its asks, deletes and what it says,
 * the copy in pieces, the library's own subtitles and the poster. Every answer comes from the store at once (rule 8):
 * the work is the minute round's, poked here in the background. The file is sent in pieces of 32 MB at most, so each
 * request ends well inside the 100 s cut away from home, and a dropped one is asked again from where it stopped.
 */
export async function offlineRoutes(
  app: FastifyInstance,
  opts: {
    copies: OfflineCopies;
    /** Plex's own Downloads: an Optimized for Mobile version (offline.ts `askOptimize`). */
    optimize: (ratingKey: string) => Promise<OptimizeAnswer | unknown>;
    /** Plex's poster at its path, small; null when Plex has none or does not answer. */
    poster: (thumb: string) => Promise<{ type: string; body: Buffer } | null>;
    /** The title's films or episodes in Plex for the "Take on a flight" sheet (ratingKey, length, watched). */
    choices: (q: Record<string, string | undefined>) => Promise<{ known: boolean; items?: Choice[] }>;
    /** Core's log (info): one line per request of a phone. */
    log?: (m: string) => void;
  },
) {
  const { copies } = opts;
  const deviceOf = (req: { headers: Record<string, unknown> }) => {
    const v = req.headers[DEVICE_HEADER];
    return typeof v === 'string' && DEVICE_FORM.test(v) ? v : null;
  };
  // Every request of a phone (it names itself) about its copies, in one line: the route's name, the status, the time.
  // On 2 December 2026 the log said nothing of the phone (only slow requests are logged), and a copy 7 minutes late could
  // not be followed. Never a title or an id's meaning: the route's own name only.
  if (opts.log) {
    const log = opts.log;
    app.addHook('onResponse', async (req, reply) => {
      const url = req.routeOptions?.url ?? '';
      if (!url.startsWith('/api/offline')) return;
      const device = deviceOf(req);
      if (!device) return;
      const name = url === '/api/offline' ? 'list' : url.replace(/^\/api\/offline\/(:id\/)?/, '').replace(/\/:name$/, '').replace(/^:id$/, 'item');
      log(`Offline copies: phone ${device.slice(0, 6)}… ${req.method} ${name} ${reply.statusCode} ${Math.round(reply.elapsedTime)} ms`);
    });
  }
  // A request with no body is taken whatever content type it names. Android's HttpURLConnection names a form type on a
  // DELETE that sends nothing, and every delete of a copy by a phone was answered 415 (154 times in one log). Only for
  // these routes (this plugin's own scope); a body of a type Core does not read is refused as before.
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => {
    if (!String(body).length) return done(null, undefined);
    done(Object.assign(new Error('Unsupported Media Type'), { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' }));
  });
  // The round in the background: Plex told, the next copy begun (never waited for here).
  const poke = () => void copies.round().catch(() => {});

  app.get('/api/offline', async (req) => copies.list(deviceOf(req)));

  app.get<{ Querystring: Record<string, string | undefined> }>('/api/offline/choices', async (req) => opts.choices(req.query ?? {}).catch(() => ({ known: false })));

  app.post<{ Body: { items?: unknown } }>('/api/offline', async (req, reply) => {
    const device = deviceOf(req);
    if (!device) return reply.code(400).send({ error: 'no_device' });
    const raw = req.body?.items;
    const items = Array.isArray(raw) ? raw : [];
    if (items.length > ASK_MAX) return reply.code(400).send({ error: 'too_many', max: ASK_MAX });
    const ok = items.length > 0 && items.every((x) => x && typeof x === 'object' && ((x as { kind?: unknown }).kind === 'movie' || (x as { kind?: unknown }).kind === 'episode') && KEY_FORM.test(String((x as { ratingKey?: unknown }).ratingKey ?? '')));
    if (!ok) return reply.code(400).send({ error: 'bad_items' });
    const r = await copies.ask(device, items.map((x) => ({ kind: (x as { kind: 'movie' | 'episode' }).kind, ratingKey: String((x as { ratingKey: unknown }).ratingKey) })));
    poke();
    return r;
  });

  // The phone's last copy runs (the app sends its whole list, the last 20): kept per phone for the report and State now.
  app.post<{ Body: { runs?: unknown; app?: unknown } }>('/api/offline/phone-log', async (req, reply) => {
    const device = deviceOf(req);
    if (!device) return reply.code(400).send({ error: 'no_device' });
    if (!copies.phoneLog(device, req.body?.runs, req.body?.app)) return reply.code(400).send({ error: 'bad_runs' });
    return { ok: true };
  });

  app.post('/api/offline/delete-watched', async (req, reply) => {
    const device = deviceOf(req);
    if (!device) return reply.code(400).send({ error: 'no_device' });
    const removed = copies.removeWatched(device);
    return { removed, ...copies.list(device) };
  });

  app.post<{ Body: { ratingKey?: unknown } }>('/api/offline/plex', async (req, reply) => {
    const rk = String(req.body?.ratingKey ?? '');
    if (!KEY_FORM.test(rk)) return reply.code(400).send({ error: 'bad_key' });
    return opts.optimize(rk).catch(() => ({ ok: false, pass: false, why: 'refused' }));
  });

  app.delete<{ Params: { id: string } }>('/api/offline/:id', async (req, reply) => {
    const device = deviceOf(req);
    if (!device) return reply.code(400).send({ error: 'no_device' });
    if (!copies.remove(device, req.params.id)) return reply.code(404).send({ error: 'not_found' });
    return copies.list(device);
  });

  app.post<{ Params: { id: string }; Body: { onDevice?: unknown; watched?: unknown; positionMs?: unknown } }>('/api/offline/:id/state', async (req, reply) => {
    const device = deviceOf(req);
    if (!device) return reply.code(400).send({ error: 'no_device' });
    const b = req.body ?? {};
    const said = copies.report(device, req.params.id, { onDevice: b.onDevice === true, watched: b.watched === true, positionMs: typeof b.positionMs === 'number' ? b.positionMs : undefined });
    if (!said) return reply.code(404).send({ error: 'not_found' });
    if (b.watched === true || typeof b.positionMs === 'number') poke();
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/offline/:id/file', async (req, reply) => {
    const f = copies.fileOf(req.params.id);
    const st = f ? await fs.promises.stat(f.file).catch(() => null) : null;
    if (!f || !st) return reply.code(404).send({ error: 'not_ready' });
    const range = rangeOf(typeof req.headers.range === 'string' ? req.headers.range : undefined, st.size);
    if (!range) return reply.code(416).header('content-range', `bytes */${st.size}`).send({ error: 'bad_range' });
    const whole = range.start === 0 && range.end === st.size - 1 && !req.headers.range;
    reply
      .code(whole ? 200 : 206)
      .header('accept-ranges', 'bytes')
      .header('etag', f.etag)
      .header('content-type', 'video/mp2t')
      .header('content-length', String(range.end - range.start + 1));
    if (!whole) reply.header('content-range', `bytes ${range.start}-${range.end}/${st.size}`);
    return reply.send(fs.createReadStream(f.file, { start: range.start, end: range.end }));
  });

  app.get<{ Params: { id: string; name: string } }>('/api/offline/:id/sub/:name', async (req, reply) => {
    const m = /^(he|en)\.srt$/.exec(req.params.name);
    const file = m ? copies.subOf(req.params.id, m[1]) : null;
    const body = file ? await fs.promises.readFile(file).catch(() => null) : null;
    if (!body) return reply.code(404).send({ error: 'no_subtitle' });
    // Served to a phone that named itself: it has this version now (the page stops saying it is coming).
    const device = req.headers['x-cineharbor-device'];
    if (typeof device === 'string' && m) copies.subTaken(device, req.params.id, m[1]);
    return reply.header('content-type', 'application/x-subrip').send(body);
  });

  app.get<{ Params: { id: string } }>('/api/offline/:id/poster.jpg', async (req, reply) => {
    const thumb = copies.posterOf(req.params.id);
    const p = thumb ? await opts.poster(thumb).catch(() => null) : null;
    if (!p) return reply.code(404).send({ error: 'no_poster' });
    return reply.header('content-type', p.type).header('cache-control', 'max-age=86400').send(p.body);
  });
}
