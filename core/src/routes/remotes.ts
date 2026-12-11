import type { FastifyInstance } from 'fastify';
import type { GoogleTvRemote } from '../tv/googletv/remote.ts';
import type { LgRemote, LgRemoteError } from '../tv/lgremote.ts';

/**
 * The remotes of Settings: the Google TV Streamer's (by its mark in Devices at home: 12 hex signs) and the LG TVs'
 * (by the TV's id in Settings → TVs). Every route answers at once or within a request's own limits (a tap is one
 * message); nothing here is ever sent again by itself. No answer carries a key, an address or an identifier.
 */
/** The log line of a request names the route as written here, never the address asked for (it holds a device's id). */
export const remoteLogSerializers = { req: (req: { method?: string; routeOptions?: { url?: string } }) => `${req.method ?? ''} ${req.routeOptions?.url ?? '/api/(a remote)'}` };

const LG_CODE: Record<LgRemoteError, number> = { not_paired: 409, tv_off: 502, refused: 409, no_answer: 502, tv_said_no: 502, bad_key: 400, bad_text: 400, not_listed: 409, no_wake: 409 };

export async function remoteRoutes(app: FastifyInstance, opts: { googleTv: GoogleTvRemote; lg: LgRemote; lgIds: () => string[] }) {
  const g = opts.googleTv;
  const dev = (v: string) => (/^[0-9a-f]{12}$/.test(v) ? v : null);
  type P = { Params: { id: string } };
  const gtvCode = (e: string) => (e.startsWith('bad_') ? 400 : e === 'busy' || e === 'busy_other' || e === 'not_paired' || e === 'refused' || e === 'no_try' ? 409 : e === 'store_failed' ? 500 : 502);

  app.get('/api/googletvs', async () => g.list());
  /** The owner's "Pair": the only request that makes the TV show a code. */
  app.post<P>('/api/googletvs/:id/pair', async (req, reply) => {
    const id = dev(req.params.id);
    if (!id) return reply.code(400).send({ error: 'bad_id' });
    const r = g.startPair(id);
    return r.ok ? r : reply.code(gtvCode(r.error)).send(r);
  });
  app.post<P & { Body: { code?: unknown } }>('/api/googletvs/:id/code', async (req, reply) => {
    const id = dev(req.params.id);
    if (!id) return reply.code(400).send({ error: 'bad_id' });
    const r = g.sendCode(id, typeof req.body?.code === 'string' ? req.body.code : '');
    return r.ok ? r : reply.code(gtvCode(r.error)).send(r);
  });
  app.post<P>('/api/googletvs/:id/cancel', async (req, reply) => {
    const id = dev(req.params.id);
    return id ? g.cancel(id) : reply.code(400).send({ error: 'bad_id' });
  });
  app.post<P>('/api/googletvs/:id/forget', async (req, reply) => {
    const id = dev(req.params.id);
    if (!id) return reply.code(400).send({ error: 'bad_id' });
    const r = g.forget(id);
    return r.ok ? r : reply.code(500).send(r);
  });
  /** The remote: `open` when the page shows it (connected at once, so the first tap is quick), one `key` per tap. */
  app.post<P>('/api/googletvs/:id/remote/open', async (req, reply) => {
    const id = dev(req.params.id);
    if (!id) return reply.code(400).send({ error: 'bad_id' });
    const r = g.remoteOpen(id);
    return r.ok ? r : reply.code(409).send(r);
  });
  app.post<P & { Body: { key?: unknown } }>('/api/googletvs/:id/remote/key', async (req, reply) => {
    const id = dev(req.params.id);
    if (!id) return reply.code(400).send({ error: 'bad_id' });
    const r = await g.remoteKey(id, req.body?.key);
    return r.ok ? r : reply.code(gtvCode(r.error)).send(r);
  });
  app.post<P & { Body: { text?: unknown } }>('/api/googletvs/:id/remote/text', async (req, reply) => {
    const id = dev(req.params.id);
    if (!id) return reply.code(400).send({ error: 'bad_id' });
    const r = await g.remoteText(id, req.body?.text);
    return r.ok ? r : reply.code(gtvCode(r.error)).send(r);
  });
  app.post<P>('/api/googletvs/:id/remote/close', async (req, reply) => {
    const id = dev(req.params.id);
    return id ? g.remoteClose(id) : reply.code(400).send({ error: 'bad_id' });
  });

  // ---- LG ----------------------------------------------------------------------------------------------------------
  const lg = opts.lg;
  const tv = (v: string) => (opts.lgIds().includes(v) ? v : null);
  const answer = <T extends { ok: boolean; error?: LgRemoteError }>(r: T, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (r.ok) {
      // A request's answer from the TV is not passed on as it is: only what the page needs.
      const { answer: _a, ...rest } = r as T & { answer?: unknown };
      return rest;
    }
    return reply.code(LG_CODE[r.error!] ?? 502).send(r);
  };
  const lgRoute = (path: string, fn: (id: string, body: Record<string, unknown>) => Promise<{ ok: boolean; error?: LgRemoteError }>) =>
    app.post<P & { Body: Record<string, unknown> }>(`/api/lgremote/:id/${path}`, async (req, reply) => {
      const id = tv(req.params.id);
      if (!id) return reply.code(404).send({ ok: false, error: 'not_paired' });
      return answer(await fn(id, req.body ?? {}), reply);
    });
  lgRoute('open', (id) => lg.open(id));
  lgRoute('button', (id, b) => lg.button(id, b.key));
  lgRoute('pad', (id, b) => lg.pad(id, { ...(b.click === true ? { click: true as const } : {}), ...(b.move && typeof b.move === 'object' ? { move: b.move as { dx: unknown; dy: unknown } } : {}), ...(b.scroll !== undefined ? { scroll: b.scroll } : {}) }));
  lgRoute('power-off', (id) => lg.powerOff(id));
  lgRoute('turn-on', (id) => lg.turnOn(id));
  lgRoute('inputs', (id) => lg.inputs(id));
  lgRoute('input', (id, b) => lg.input(id, b.input));
  lgRoute('apps', (id) => lg.apps(id));
  lgRoute('app', (id, b) => lg.launch(id, b.app));
  lgRoute('text', (id, b) => lg.text(id, b.text));
  lgRoute('enter', (id) => lg.enter(id));
  lgRoute('backspace', (id) => lg.backspace(id));
  app.post<P>('/api/lgremote/:id/close', async (req) => lg.close(req.params.id));
}
