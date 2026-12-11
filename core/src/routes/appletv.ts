import type { FastifyInstance } from 'fastify';
import type { AppleTvPairing, PlayItem, RemotePlayer } from '../tv/appletv/pairing.ts';
import { PlayOrders, readOrder } from '../tv/playorders.ts';
import { asleepBefore, PlayUndo, undoOf, type Stopped } from '../tv/undo.ts';

/**
 * Settings → TVs → Apple TV: the boxes found, pairing one with the code its TV shows, forgetting one.
 * Every route answers at once from what Core holds; the talking to a box runs behind it (the page asks the list
 * again while something is going on). No answer ever carries a key, an address or an identifier of a box: a box
 * is named by a mark that means something to this Mac alone.
 */
/**
 * Given where these routes are registered (`logSerializers`): the log line of a request names the route as it is
 * written here, never the address asked for. The address holds the page's name of a box (a mark).
 */
export const appleTvLogSerializers = { req: (req: { method?: string; routeOptions?: { url?: string } }) => `${req.method ?? ''} ${req.routeOptions?.url ?? '/api/appletvs/(a box)'}` };

export async function appleTvRoutes(app: FastifyInstance, opts: { pairing: AppleTvPairing; player?: (id: string) => Promise<RemotePlayer | null>; item?: (body: unknown) => Promise<PlayItem | { error: string }>; orders?: PlayOrders | null; undo?: PlayUndo | null; waitMs?: number }) {
  const p = opts.pairing;
  const orders = opts.orders ?? PlayOrders.instance;
  const undo = opts.undo ?? PlayUndo.instance;
  /**
   * Undo of a play on a box (tv/undo.ts): once the play order has ended (3 minutes at most), the box's own Back, as
   * the mini player's Stop. A box that was asleep before the tap: its TV turned off by the box's path to the screen,
   * as the mini player's "Turn off the TV" does; the box itself is never sent an order from here (its orders start
   * from its card alone). With no path the play is stopped and the TV left on (said so).
   */
  undo?.way('atv', async (rec) => {
    const until = Date.now() + 180_000;
    while (p.list().boxes.find((b) => b.id === rec.target)?.acting === 'play' && Date.now() < until) await new Promise((r) => setTimeout(r, opts.waitMs ?? 2000));
    const { appleTvMini } = await import('../tv/appletv/mini.ts');
    const mini = appleTvMini.instance;
    if (!mini) return { stopped: 'no', off: rec.wasOff ? 'cannot' : 'not_needed' };
    const word = (e: string): Stopped => (e === 'not_playing' ? 'nothing_playing' : 'no');
    if (rec.wasOff) {
      const r = await mini.act(rec.target, 'power', undefined, rec.ratingKey);
      if (r.ok) return { stopped: 'yes', off: 'yes' };
      if (r.error !== 'not_here') return { stopped: word(r.error), off: 'no' };
    }
    const r = await mini.act(rec.target, 'stop', undefined, rec.ratingKey);
    return { stopped: r.ok ? 'yes' : word(r.error), off: rec.wasOff ? 'cannot' : 'not_needed' };
  });
  /**
   * The Plex player the mini player's remote is for, as Plex says it right now (W-1): undefined when the page sent
   * none (the card), null when Plex does not know it or did not answer (then it is never taken for a box).
   */
  const playerOf = async (body: unknown): Promise<RemotePlayer | null | undefined> => {
    const v = (body as { player?: unknown } | null)?.player;
    if (v === undefined) return undefined;
    // Item 13: a film sent straight to a box by AirPlay (the mini player's `air:<box>`): no Plex player but the box it
    // was sent to; the pairing takes it only for that very box while the film goes on there.
    const air = typeof v === 'string' ? /^air:([0-9a-f]{12})$/.exec(v) : null;
    if (air) return { id: v as string, product: 'AirPlay', address: '', airplay: air[1] };
    if (typeof v !== 'string' || !/^[\w.:-]{1,100}$/.test(v) || !opts.player) return null;
    return opts.player(v).catch(() => null);
  };
  const id = (v: string) => (/^[0-9a-f]{12}$/.test(v) ? v : null);

  app.get('/api/appletvs', async () => p.list());

  /**
   * The page with the card, or a title page with Apple TV buttons, is shown: Core reads each paired box's power in
   * the background (the power question only; at most once a minute per box). Answers at once.
   */
  app.post('/api/appletvs/power', async () => {
    p.readPowers().catch(() => {});
    return { ok: true };
  });

  /** Looks for the Apple TVs (a question on the home network; nothing shows on any screen). */
  app.post('/api/appletvs/look', async () => {
    p.look().catch(() => {});
    return { looking: true };
  });

  /** The owner's "Pair": the only request that makes a TV show a code. */
  app.post<{ Params: { id: string } }>('/api/appletvs/:id/pair', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const r = p.startPair(box);
    return r.ok ? r : reply.code(409).send(r);
  });

  app.post<{ Params: { id: string }; Body: { code?: unknown; try?: unknown } }>('/api/appletvs/:id/code', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const b = req.body ?? {};
    const r = p.sendCode(box, typeof b.try === 'string' ? b.try : undefined, typeof b.code === 'string' ? b.code : '');
    return r.ok ? r : reply.code(r.error === 'bad_code' ? 400 : 409).send(r);
  });

  app.post<{ Params: { id: string } }>('/api/appletvs/:id/cancel', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const r = p.cancel(box);
    return r.ok ? r : reply.code(409).send(r);
  });

  /**
   * The owner's "Check the connection": pair-verify with a paired box. It contacts the box (which may wake it), so
   * it runs only on this tap. Answers at once; the list says when it has ended and how.
   */
  app.post<{ Params: { id: string } }>('/api/appletvs/:id/check', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const r = p.startCheck(box);
    return r.ok ? r : reply.code(409).send(r);
  });

  /**
   * The owner's "Ask the Apple TV": is it awake, is Plex on it. It changes nothing on the box; it does contact it,
   * so it runs only on this tap. Answers at once; the list says when it has ended and what the box said.
   */
  app.post<{ Params: { id: string } }>('/api/appletvs/:id/ask', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const r = p.startAsk(box);
    return r.ok ? r : reply.code(r.error === 'store_failed' ? 500 : 409).send(r);
  });

  /**
   * The owner's orders: wake (`wake`), put to sleep (`sleep`), open Plex (`plex`). Each only on this tap; answers at
   * once, and the list says when the order has ended and what the box then said. Never sent again by itself.
   */
  app.post<{ Params: { id: string }; Body: { what?: unknown } }>('/api/appletvs/:id/order', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const what = req.body?.what;
    if (what !== 'wake' && what !== 'sleep' && what !== 'plex') return reply.code(400).send({ error: 'bad_order' });
    const r = p.startOrder(box, what);
    return r.ok ? r : reply.code(r.error === 'store_failed' ? 500 : 409).send(r);
  });

  /**
   * The profile to switch to before Plex is opened on this box (slice 3): `account` is the handle the list gives
   * (never the box's own id of the account), or null for "none: do not change". Saved at once; nothing is sent.
   */
  app.post<{ Params: { id: string }; Body: { account?: unknown } }>('/api/appletvs/:id/profile', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const account = req.body?.account;
    if (account !== null && (typeof account !== 'string' || !/^[0-9a-f]{12}$/.test(account))) return reply.code(400).send({ error: 'bad_account' });
    const r = p.setProfile(box, account);
    return r.ok ? r : reply.code(r.error === 'store_failed' ? 500 : 409).send(r);
  });

  /**
   * The remote (P7-6 to P7-8): `open` when the page shows it (the connection is made at once, so that taps are
   * quick), one `key` per tap by its name, `close` when the page hides it or leaves. The connection is also closed
   * after a minute without a key. A key while the box is asked, ordered, checked or paired is refused (409).
   */
  app.post<{ Params: { id: string }; Body: { player?: unknown } }>('/api/appletvs/:id/remote/open', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const player = await playerOf(req.body);
    // From the card: answered at once. From the mini player: answered once the box is proved to be the player's.
    const r = player === undefined ? p.remoteOpen(box) : await p.remoteOpenFor(box, player);
    return r.ok ? r : reply.code(r.error === 'no_connection' ? 502 : 409).send(r);
  });
  app.post<{ Params: { id: string }; Body: { key?: unknown; player?: unknown } }>('/api/appletvs/:id/remote/key', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const r = await p.remoteKey(box, req.body?.key, await playerOf(req.body));
    if (r.ok) return r;
    return reply.code(r.error === 'bad_key' ? 400 : r.error === 'busy' || r.error === 'not_paired' || r.error === 'unsure_box' ? 409 : 502).send(r);
  });
  app.post<{ Params: { id: string } }>('/api/appletvs/:id/remote/close', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    return p.remoteClose(box);
  });

  /**
   * Play a title on this box (A1 to A4), from a title's page: `key` (the item in Plex) or `q` (the title's details),
   * as the TV buttons send them. Answers once the item is known in Plex; the box's part runs behind a saved order,
   * and the list says how it ended (playing, sent and not seen yet, or Plex opened plain).
   */
  app.post<{ Params: { id: string }; Body: { key?: unknown; q?: unknown; fromStart?: unknown; takeOver?: unknown; order?: unknown } }>('/api/appletvs/:id/play', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const play = async () => {
      if (!opts.item) return { code: 400, body: { ok: false, error: 'plex_not_connected' } };
      const item = await opts.item(req.body ?? {}).catch(() => ({ error: 'plex_unreachable' }));
      if ('error' in item) return { code: item.error === 'not_in_plex' ? 404 : item.error === 'plex_unreachable' ? 502 : 400, body: { ok: false, error: item.error } };
      // The sheet's "From the start": Plex's Resume or Play from the beginning (Play by Search).
      // The owner's tap after the box was found busy: stop what is on it and play this, or continue this (atv-busy).
      // `replace` (item 1): the watch sheet's new title ends what plays there by itself.
      const takeOver = req.body?.takeOver === 'stop' || req.body?.takeOver === 'continue' || req.body?.takeOver === 'replace' ? req.body.takeOver : undefined;
      // Undo's record first (rule 1): the box asleep before the tap, by its last reading of 5 minutes at most.
      const asleep = asleepBefore(p.list().boxes.find((b) => b.id === box)?.power, Date.now());
      const undoId = undo ? await undo.begin('atv', box, item.ratingKey, asleep) : null;
      const r = p.startPlay(box, { ...item, ...(req.body?.fromStart === true ? { fromStart: true } : {}), ...(takeOver ? { takeOver } : {}) });
      return r.ok ? { code: 200, body: { ...r, ...undoOf(undo, undoId) }, key: item.ratingKey } : { code: r.error === 'store_failed' ? 500 : r.error === 'bad_item' ? 400 : 409, body: r, key: item.ratingKey };
    };
    const r = orders ? await orders.run('atv', box, readOrder(req.body, req.headers['user-agent']), play) : await play();
    return reply.code(r.code).send(r.body);
  });

  app.post<{ Params: { id: string } }>('/api/appletvs/:id/forget', async (req, reply) => {
    const box = id(req.params.id);
    if (!box) return reply.code(400).send({ error: 'bad_id' });
    const r = p.forget(box);
    // A store that could not be written: said in a fixed word, never with the store's own message.
    return r.ok ? r : reply.code(r.error === 'store_failed' ? 500 : 409).send(r);
  });
}
