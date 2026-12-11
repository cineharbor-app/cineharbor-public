import type { FastifyInstance } from 'fastify';
import type { AirPlayVideo } from '../tv/airplay/manager.ts';
import { relayToPlex, serveBytes, type Hit, type ProbeFilm, type StreamHandles } from '../tv/airplay/stream.ts';
import { TEST_FILM_MP4 } from '../tv/airplay/testfilm.ts';
import { PlayOrders, readOrder } from '../tv/playorders.ts';
import { asleepBefore, PlayUndo, undoOf } from '../tv/undo.ts';

/**
 * Video by AirPlay to an Apple TV (step A; tv/airplay/manager.ts): pairing a box for AirPlay, playing a title on it
 * and stopping it, and the film's one-time address the box fetches. Every route but the film's answers at once.
 * No answer carries a key, an address or an identifier of a box: a box is named by its mark, as on the Apple TV card.
 */
/** The log names the route as written here: the address holds a box's mark, and the film's one-time handle. */
export const airplayLogSerializers = { req: (req: { method?: string; routeOptions?: { url?: string } }) => `${req.method ?? ''} ${req.routeOptions?.url ?? '/api/airplay/(…)'}` };

export async function airplayRoutes(app: FastifyInstance, opts: { video: AirPlayVideo; handles: StreamHandles; boxes: () => { id: string; name: string | null }[]; item: (body: unknown) => Promise<{ ratingKey: string } | { error: string }>; plex: () => { base: string; token: string; clientId: string } | null; probeFilm?: ProbeFilm; power?: (box: string) => { at: number; state: string } | null; orders?: PlayOrders | null; undo?: PlayUndo | null }) {
  const v = opts.video;
  const orders = opts.orders ?? PlayOrders.instance;
  const undo = opts.undo ?? PlayUndo.instance;
  /**
   * Undo of a film sent straight to a box (tv/undo.ts): stopped, as its Stop does. A box that was asleep before the
   * tap: the film stopped and its TV turned off by the box's path to the screen, as the mini player's "Turn off the
   * TV" does; with no path, stopped only (the box itself is never sent an order from here).
   */
  undo?.way('air', async (rec) => {
    if (rec.wasOff) {
      const { directControl, liveSources } = await import('../tv/directnow.ts');
      const r = await directControl(await liveSources(), `air:${rec.target}`, 'power', undefined, rec.ratingKey).catch(() => null);
      if (r?.ok) return { stopped: 'yes', off: 'yes' };
    }
    const r = v.stopPlay(rec.target);
    return { stopped: r.ok ? 'yes' : 'nothing_playing', off: rec.wasOff ? 'cannot' : 'not_needed' };
  });
  const id = (s: string) => (/^[0-9a-f]{12}$/.test(s) ? s : null);

  // The Apple TVs the card lists, each with its name as it says it now (null: not answering), and its AirPlay state.
  app.get('/api/airplay', async () => ({ boxes: Object.fromEntries(opts.boxes().map((b) => [b.id, { name: b.name, ...v.view(b.id) }])) }));

  app.post<{ Params: { id: string } }>('/api/airplay/:id/pair', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    const r = v.startPair(box);
    return r.ok ? r : reply.code(409).send(r);
  });
  app.post<{ Params: { id: string }; Body: { code?: unknown } }>('/api/airplay/:id/code', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    const r = v.sendCode(box, req.body?.code);
    return r.ok ? r : reply.code(r.error === 'bad_code' ? 400 : 409).send(r);
  });
  app.post<{ Params: { id: string } }>('/api/airplay/:id/cancel', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    return v.cancelPair(box);
  });
  app.post<{ Params: { id: string } }>('/api/airplay/:id/forget', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    const r = v.forget(box);
    return r.ok ? r : reply.code(409).send(r);
  });
  // The title as the Apple TV buttons send it (its Plex key, or its details), found on this server first.
  app.post<{ Params: { id: string }; Body: { key?: unknown; q?: unknown; from?: unknown; order?: unknown } }>('/api/airplay/:id/play', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    if (req.body?.from !== 'kept' && req.body?.from !== 'start') return reply.code(400).send({ error: 'bad_item' });
    const from = req.body.from;
    const play = async () => {
      const it = await opts.item(req.body).catch(() => ({ error: 'plex_no_answer' }));
      if ('error' in it) return { code: 409, body: { ok: false, error: it.error } };
      // Undo's record first (rule 1): the box asleep before the tap, by its last reading of 5 minutes at most.
      const undoId = undo ? await undo.begin('air', box, it.ratingKey, asleepBefore(opts.power?.(box), Date.now())) : null;
      const r = v.play(box, it.ratingKey, from);
      return r.ok ? { code: 200, body: { ...r, ...undoOf(undo, undoId) }, key: it.ratingKey } : { code: r.error === 'bad_item' ? 400 : 409, body: r, key: it.ratingKey };
    };
    const r = orders ? await orders.run('air', box, readOrder(req.body, req.headers['user-agent']), play) : await play();
    return reply.code(r.code).send(r.body);
  });
  // "Test AirPlay": up to four short test plays one after another, in the background (the card follows GET /api/airplay).
  // A box whose way is known is tested by that way only; `all` ("Test every way again") runs the full test.
  app.post<{ Params: { id: string }; Body: { all?: unknown } }>('/api/airplay/:id/probe', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    const r = v.probe(box, { all: req.body?.all === true });
    return r.ok ? r : reply.code(409).send(r);
  });
  // The test's own film, served by Core from its own bytes (never Plex), at home only; every request is counted.
  app.route<{ Params: { token: string } }>({
    method: ['GET', 'HEAD'],
    url: '/api/airplay/probe/:token/*',
    handler: async (req, reply) => {
      const film = opts.probeFilm;
      const prefix = `/api/airplay/probe/${req.params.token}/`;
      const rest = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : '';
      const kind = film ? film.seen(req.params.token, rest, !!req.headers['cf-connecting-ip']) : null;
      const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const answer = (code: number) => {
        if (kind) film!.hit(kind, req.method, !!range, code);
        return reply.code(code).send(code === 200 ? 'ok' : { error: code === 403 ? 'home_only' : 'not_found' });
      };
      if (!kind) return answer(404);
      if (kind === 'from away') return answer(403);
      if (kind === 'ping') return answer(200);
      if (kind !== 'test film') return answer(404);
      reply.hijack();
      const status = serveBytes(TEST_FILM_MP4, range, req.method === 'HEAD' ? 'HEAD' : 'GET', reply.raw);
      film!.hit(kind, req.method, !!range, status);
    },
  });
  app.post<{ Params: { id: string } }>('/api/airplay/:id/stop', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(404).send({ error: 'not_found' });
    const r = v.stopPlay(box);
    return r.ok ? r : reply.code(409).send(r);
  });

  // The film, for the box only: a one-time handle, relayed to Plex on this Mac with the token in a header.
  app.route<{ Params: { handle: string } }>({
    method: ['GET', 'HEAD'],
    url: '/api/airplay/stream/:handle/*',
    handler: async (req, reply) => {
      const t0 = Date.now();
      const prefix = `/api/airplay/stream/${req.params.handle}/`;
      const rest = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : '';
      // Every request is counted for the play's trace, whatever its answer: whether the box ever reached Core at all
      // is what tells a firewall from a box that refuses the film.
      const seen = opts.handles.seen(req.params.handle, rest);
      const answer = (code: number, body: unknown) => {
        opts.handles.hit(seen, code);
        return reply.code(code).send(body);
      };
      // Through the tunnel means from away: the box is at home, and a film is not sent out this way.
      if (req.headers['cf-connecting-ip']) {
        if (seen.owner) seen.kind = 'from away';
        return answer(403, { error: 'home_only' });
      }
      // Core's own check, before /play, that it answers on the address it gives the box: never sent on to Plex.
      if (seen.kind === 'ping') return answer(200, 'ok');
      const path = opts.handles.resolve(req.params.handle, rest);
      if (!path) return answer(404, { error: 'not_found' });
      const plex = opts.plex();
      if (!plex) return answer(503, { error: 'plex_not_connected' });
      // A few connections per handle at a time: the box reads a film with one or two.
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
      const got = await relayToPlex({ ...plex, clientId: opts.handles.clientOf(req.params.handle) ?? plex.clientId, path, range, method: req.method === 'HEAD' ? 'HEAD' : 'GET', limitMs: 20_000, idleMs: 60_000, onDone: (bytes, first) => (rec ? opts.handles.finish(seen, rec, bytes, first, Date.now() - t0) : ((size = bytes), (firstSeen = first), (endMs = Date.now() - t0))) }, reply.raw);
      const type = reply.raw.getHeader('content-type');
      rec = opts.handles.hit(seen, reply.raw.statusCode || got, got, typeof type === 'string' ? type : null);
      // From the device's request to Plex's first byte (the relay's answer starts with it).
      rec.firstMs = Date.now() - t0;
      if (size !== null) opts.handles.finish(seen, rec, size, firstSeen, endMs);
    },
  });
}
