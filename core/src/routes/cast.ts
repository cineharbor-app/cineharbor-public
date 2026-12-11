import type { FastifyInstance } from 'fastify';
import type { CastVideo } from '../tv/cast/manager.ts';
import { CORS, relayToPlex, type Hit, type StreamHandles } from '../tv/airplay/stream.ts';
import { PlayOrders, readOrder } from '../tv/playorders.ts';
import { PlayUndo, undoOf } from '../tv/undo.ts';

/**
 * Video by Google Cast (tv/cast/manager.ts): the Cast TVs at home with what each is doing, a play and its stop, and the
 * film's one-time address the device fetches (the AirPlay relay, its own handles). Every route but the film's answers at
 * once. No answer carries an address, an identifier or a handle: a device is named by its mark, as in Devices at home.
 */
/** The log names the route as written here: the address holds a device's mark, and the film's one-time handle. */
export const castLogSerializers = { req: (req: { method?: string; routeOptions?: { url?: string } }) => `${req.method ?? ''} ${req.routeOptions?.url ?? '/api/cast/(…)'}` };

export async function castRoutes(
  app: FastifyInstance,
  opts: {
    video: () => CastVideo;
    handles: StreamHandles;
    /** The Cast TVs (`cast_tv`) of Devices at home: their marks, names, models and what each is (tv/devices.ts castForm). */
    devices: () => { key: string; name: string | null; model: string | null; form?: string }[];
    item: (body: unknown) => Promise<{ ratingKey: string } | { error: string }>;
    plex: () => { base: string; token: string; clientId: string } | null;
    orders?: PlayOrders | null;
    undo?: PlayUndo | null;
  },
) {
  const orders = opts.orders ?? PlayOrders.instance;
  const undo = opts.undo ?? PlayUndo.instance;
  // Undo of a play by Google Cast (tv/undo.ts): the play is stopped, as its Stop does. A Cast TV is not turned off.
  undo?.way('cast', async (rec) => {
    const r = opts.video().stopPlay(rec.target);
    return { stopped: r.ok ? 'yes' : 'nothing_playing', off: rec.wasOff ? 'cannot' : 'not_needed' };
  });
  const mark = (s: string) => (/^[0-9a-f]{12}$/.test(s) ? s : null);
  const known = (s: string) => opts.devices().some((d) => d.key === s);

  // The Cast TVs at home, each with its name, its model as it says it, what it is (a player plugged into a TV, a TV, or
  // a tablet or hub that is its own screen: the page names it so, item 9), and what CineHarbor is doing with it.
  app.get('/api/cast', async () => ({ devices: Object.fromEntries(opts.devices().map((d) => [d.key, { name: d.name, model: d.model, form: d.form ?? 'tv', ...opts.video().view(d.key) }])) }));

  // The title as the TV buttons send it (its Plex key, or its details), found on this server first.
  app.post<{ Params: { id: string }; Body: { key?: unknown; q?: unknown; from?: unknown; order?: unknown } }>('/api/cast/:id/play', async (req, reply) => {
    const dev = mark(req.params.id);
    if (!dev || !known(dev)) return reply.code(404).send({ error: 'not_found' });
    if (req.body?.from !== 'kept' && req.body?.from !== 'start') return reply.code(400).send({ error: 'bad_item' });
    const from = req.body.from;
    const play = async () => {
      const it = await opts.item(req.body).catch(() => ({ error: 'plex_no_answer' }));
      if ('error' in it) return { code: 409, body: { ok: false, error: it.error } };
      // Undo's record first (rule 1), with Plex's mark of the title before the play.
      const undoId = undo ? await undo.begin('cast', dev, it.ratingKey) : null;
      const r = opts.video().play(dev, it.ratingKey, from);
      return r.ok ? { code: 200, body: { ...r, ...undoOf(undo, undoId) }, key: it.ratingKey } : { code: r.error === 'bad_item' ? 400 : 409, body: r, key: it.ratingKey };
    };
    const r = orders ? await orders.run('cast', dev, readOrder(req.body, req.headers['user-agent']), play) : await play();
    return reply.code(r.code).send(r.body);
  });
  app.post<{ Params: { id: string } }>('/api/cast/:id/stop', async (req, reply) => {
    const dev = mark(req.params.id);
    if (!dev) return reply.code(404).send({ error: 'not_found' });
    const r = opts.video().stopPlay(dev);
    return r.ok ? r : reply.code(409).send(r);
  });

  // The film and its subtitles' track, for the device only: a one-time handle, relayed to Plex on this Mac with the
  // token in a header (the track is Core's own). A Cast device's player reads them from Google's origin: CORS headers
  // on every answer, and its preflight answered.
  const home = (h: Record<string, unknown>) => !h['cf-connecting-ip'];
  app.route<{ Params: { handle: string } }>({
    method: 'OPTIONS',
    url: '/api/cast/stream/:handle/*',
    handler: async (req, reply) => {
      if (!home(req.headers)) return reply.code(403).send({ error: 'home_only' });
      return reply.code(204).headers(CORS).send();
    },
  });
  app.route<{ Params: { handle: string } }>({
    method: ['GET', 'HEAD'],
    url: '/api/cast/stream/:handle/*',
    handler: async (req, reply) => {
      const t0 = Date.now();
      const prefix = `/api/cast/stream/${req.params.handle}/`;
      const rest = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : null;
      // Every request is counted for the play's trace, whatever its answer (did the device ever reach Core?).
      const seen = opts.handles.seen(req.params.handle, rest ?? '');
      const answer = (code: number, body: unknown) => {
        opts.handles.hit(seen, code);
        return reply.code(code).headers(CORS).send(body);
      };
      // Through the tunnel means from away: the device is at home, and a film is not sent out this way.
      if (!home(req.headers)) {
        if (seen.owner) seen.kind = 'from away';
        return answer(403, { error: 'home_only' });
      }
      const text = rest !== null ? opts.handles.textOf(req.params.handle, rest) : null;
      if (text !== null) {
        opts.handles.hit(seen, 200);
        return reply.code(200).headers({ ...CORS, 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'no-store' }).send(text);
      }
      const path = rest !== null ? opts.handles.resolve(req.params.handle, rest) : null;
      if (!path) return answer(404, { error: 'not_found' });
      const plex = opts.plex();
      if (!plex) return answer(503, { error: 'plex_not_connected' });
      // A few connections per handle at a time.
      const release = opts.handles.enter(req.params.handle);
      if (!release) return answer(429, { error: 'busy' });
      reply.raw.on('close', release);
      reply.hijack();
      const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      // Counted when Plex's answer starts (its status and type), and its size when it ends.
      let rec: Hit | null = null;
      let size: number | null = null;
      let firstSeen: number | undefined;
      let endMs: number | undefined;
      const got = await relayToPlex({ ...plex, clientId: opts.handles.clientOf(req.params.handle) ?? plex.clientId, path, range, method: req.method === 'HEAD' ? 'HEAD' : 'GET', limitMs: 20_000, idleMs: 60_000, cors: true, onDone: (bytes, first) => (rec ? opts.handles.finish(seen, rec, bytes, first, Date.now() - t0) : ((size = bytes), (firstSeen = first), (endMs = Date.now() - t0))) }, reply.raw);
      const type = reply.raw.getHeader('content-type');
      rec = opts.handles.hit(seen, reply.raw.statusCode || got, got, typeof type === 'string' ? type : null);
      // From the device's request to Plex's first byte (the relay's answer starts with it).
      rec.firstMs = Date.now() - t0;
      if (size !== null) opts.handles.finish(seen, rec, size, firstSeen, endMs);
    },
  });
}
