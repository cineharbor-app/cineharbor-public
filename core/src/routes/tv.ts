import type { FastifyInstance } from 'fastify';
import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { PlexClient, plexItemKeyIfIndexed, plexLink } from '../plex/plex.ts';
import { HttpError } from '../engines/http.ts';
import { discoverTvs, displayName, fixingSubtitles, playOnTv, renameTv, startPairTv, stopRelay, turningOn, tvViews, undoPlay, type PlayDone } from '../tv/tvs.ts';
import { PlayOrders, readOrder, type Answer } from '../tv/playorders.ts';
import { PlayUndo, type PlexMark, type Stopped, type TurnedOff } from '../tv/undo.ts';
import { failCode, notePlaySubtitles, playStatus, trackPlay } from '../tv/playstatus.ts';
import { answerSoon } from './soon.ts';
import { lookSoon } from '../plex/history.ts';
import type { Engines } from '../engines/provision.ts';

type Q = { kind: 'movie' | 'episode'; imdb?: string; tmdb?: string; tvdb?: string; season?: number; episode?: number; title?: string; year?: number };

/** "Watch on TV": the home's TVs, naming them, pairing LG TVs, and playing on one. */
/** How long a play is kept for its Undo after it ended (the 10 seconds and the grace, with room). */
const UNDO_KEEP_JOB_MS = 60_000;

/** Plex's mark of a title and the two ways to put it back, as the self-test of the ways to watch does (server.ts). */
export function plexMarks(plex: () => PlexClient | null) {
  const lib = 'identifier=com.plexapp.plugins.library';
  type M = { viewOffset?: unknown; viewCount?: unknown };
  return {
    mark: async (key: string): Promise<PlexMark | null> => {
      const m = (await plex()?.raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${key}`).catch(() => null))?.MediaContainer.Metadata?.[0];
      return m ? { viewOffsetMs: typeof m.viewOffset === 'number' ? m.viewOffset : 0, viewCount: typeof m.viewCount === 'number' ? m.viewCount : 0 } : null;
    },
    setOffset: async (key: string, ms: number) => !!plex() && (await plex()!.raw(`/:/progress?key=${key}&${lib}&time=${Math.floor(ms)}&state=stopped`).then(() => true, () => false)),
    unwatched: async (key: string) => !!plex() && (await plex()!.raw(`/:/unscrobble?key=${key}&${lib}`).then(() => true, () => false)),
  };
}

export async function tvRoutes(app: FastifyInstance, opts: { secrets: SecretsStore; state: StateStore; engines?: () => Engines; orders?: PlayOrders; undo?: PlayUndo }) {
  const { secrets, state } = opts;
  const plex = () => {
    const s = secrets.get();
    return s.plexToken ? new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
  };
  // Every play order, by its tap (tv/playorders.ts), and Undo of a play (tv/undo.ts): one of each for all the ways.
  const orders = opts.orders ?? (PlayOrders.instance = new PlayOrders(state, (m) => app.log.info(m)));
  const undo = opts.undo ?? (PlayUndo.instance = new PlayUndo({ state, plex: plexMarks(plex), log: (m) => app.log.info(m) }));
  if (!opts.undo) undo.recover();
  /** The play of each record still in this run of Core (an Undo while it is on its way stops it there). */
  const undoJobs = new Map<string, Promise<PlayDone>>();
  undo.way('tv', async (rec, log) => {
    const p = plex();
    const job = undoJobs.get(rec.id);
    let done: PlayDone | null = null;
    if (job) {
      if (undoPlay(rec.target, job)) log('Undo: the play was still on its way to the TV: nothing more is sent to it');
      // Bounded by the play's own limits (the TV reached within 35 s, its player within 2 minutes).
      done = await job.catch(() => null);
    }
    // Read again after the wait (rule 3): what the play saved on its way.
    const now = undo.get(rec.id) ?? rec;
    const player = done?.player ?? (job ? undefined : now.player);
    let stopped: Stopped = 'nothing_playing';
    if (player && p) {
      stopRelay(player);
      const { control } = await import('../tv/remote.ts');
      stopped = await control(p, state, player, 'stop', undefined, log).then(
        () => 'yes' as const,
        () => 'no' as const,
      );
    }
    let off: TurnedOff = 'not_needed';
    if (now.wasOff || done?.woke) {
      const tvId = rec.target.startsWith('lg:') ? rec.target.slice(3) : null;
      if (!tvId) off = 'cannot';
      else {
        // The stop first, so the TV goes dark on a stopped title.
        if (stopped === 'yes') await new Promise((r) => setTimeout(r, 1500));
        const { turnOffLgTv } = await import('../tv/remote.ts');
        off = (await turnOffLgTv(state, tvId, log)) ? 'yes' : 'no';
      }
    }
    return { stopped, off };
  });

  app.get('/api/tvs', async () => {
    const p = plex();
    const players = p ? await p.players().catch(() => []) : [];
    return tvViews(state, players);
  });

  /** Title of a Plex item, for the "Watch on TV" page opened from Telegram. */
  app.get<{ Params: { key: string } }>('/api/tvs/item/:key', async (req, reply) => {
    const p = plex();
    if (!p) return reply.code(400).send({ error: 'plex_not_connected' });
    if (!/^\d+$/.test(req.params.key)) return reply.code(400).send({ error: 'bad_item' });
    type M = { title?: string; grandparentTitle?: string; parentIndex?: number; index?: number; year?: number; type?: string };
    // Only Plex itself saying "no such item" means it is gone. Plex restarting or busy is not that:
    // the page then keeps the TV buttons and asks again, instead of saying the item was deleted.
    let r: { MediaContainer: { Metadata?: M[] } } | null;
    try {
      r = await p.raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${req.params.key}`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) r = null;
      else return reply.code(502).send({ error: 'plex_unreachable' });
    }
    const m = r?.MediaContainer.Metadata?.[0];
    if (!m) return reply.code(404).send({ error: 'not_in_plex' });
    const ep = m.type === 'episode' ? `S${String(m.parentIndex ?? 0).padStart(2, '0')}E${String(m.index ?? 0).padStart(2, '0')} · ${m.title ?? ''}` : null;
    return { title: m.grandparentTitle ?? m.title ?? '', year: m.year ?? null, episode: ep };
  });

  /** Mini player: what the TVs are playing now (with the volume of one, when its controls are open, and each one's page). */
  app.get<{ Querystring: { volume?: string } }>('/api/tvs/now', async (req) => {
    const p = plex();
    if (!p) return [];
    const { nowPlaying } = await import('../tv/remote.ts');
    const list = await nowPlaying(p, state, req.query.volume, opts.engines?.() ?? null, (m) => app.log.info(m));
    // Sound on the phone (tv/phonesound.ts): offered on a play whose way carries it, with its phase when it is on.
    const { phoneSound } = await import('../tv/phonesound.ts');
    const ps = phoneSound.instance;
    return ps ? list.map((n) => ((v) => (v ? { ...n, phoneSound: v } : n))(ps.viewFor(n.player, n.ratingKey))) : list;
  });

  /** Mini player remote: play/pause, jump, tracks, volume, next episode, stop, turn off. */
  // `age`: how long ago (ms) the panel last read the position, for a seek or a skip (see `control`).
  app.post<{ Body: { player: string; action: string; value?: unknown; age?: unknown; key?: unknown; box?: unknown } }>('/api/tvs/control', async (req, reply) => {
    const p = plex();
    if (!p) return reply.code(400).send({ error: 'plex_not_connected' });
    const { control } = await import('../tv/remote.ts');
    const b = req.body ?? ({} as { player: string; action: string; value?: unknown; age?: unknown; key?: unknown; box?: unknown });
    // A title in Plex on a paired Apple TV (atv-mini): the box's own keys. The box acts only on the title Plex's
    // sessions show on it now, matched to it for certain.
    if (typeof b.box === 'string' && /^[0-9a-f]{12}$/.test(b.box)) {
      const { appleTvMini } = await import('../tv/appletv/mini.ts');
      const mini = appleTvMini.instance;
      if (!mini) return reply.code(400).send({ error: 'not_here' });
      app.log.info(`Mini player: ${String(b.action).slice(0, 12)} (an Apple TV)`);
      const r = await mini.act(b.box, String(b.action), b.value, typeof b.key === 'string' && /^\d{1,12}$/.test(b.key) ? b.key : undefined);
      return r.ok ? { ok: true, ...(r.note ? { note: r.note } : {}), ...(r.volume ? { volume: r.volume } : {}) } : reply.code(r.error === 'not_here' || r.error === 'bad_value' ? 400 : 409).send({ error: r.error });
    }
    // A play CineHarbor follows itself (Google Cast, AirPlay straight on an Apple TV): its own machine's controls.
    if (typeof b.player === 'string' && /^(cast|air):/.test(b.player)) {
      const { directControl, liveSources } = await import('../tv/directnow.ts');
      app.log.info(`Mini player: ${String(b.action).slice(0, 12)} (${b.player.slice(0, 5)})`);
      // `key`: the title the page shows: a control for it never acts on another title playing there now.
      const r = await directControl(await liveSources(), b.player, String(b.action), b.value, typeof b.key === 'string' ? b.key : undefined);
      if (!r) return reply.code(400).send({ error: 'bad_action' });
      return r.ok ? { ok: true, ...(r.note ? { note: r.note } : {}), ...(r.volume ? { volume: r.volume } : {}) } : reply.code(r.error === 'not_here' ? 400 : 409).send({ error: r.error });
    }
    const actions = ['play', 'pause', 'seek', 'skip', 'stop', 'subtitle', 'audio', 'volume', 'mute', 'next', 'prev', 'power', 'autonext'];
    if (!b.player || !actions.includes(b.action)) return reply.code(400).send({ error: 'bad_action' });
    // Volume presses are logged once per burst (see bumpVolume).
    if (b.action !== 'volume') app.log.info(`Mini player: ${b.action}${b.value != null && b.action !== 'subtitle' && b.action !== 'audio' ? ` ${String(b.value).slice(0, 20)}` : ''} (${b.player.slice(0, 8)})`);
    try {
      return await control(p, state, b.player, b.action as never, b.value, (m) => app.log.info(m), { age: typeof b.age === 'number' ? b.age : undefined });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      app.log.info(`Mini player: ${b.action} failed: ${msg}`);
      return reply.code(502).send({ error: failCode(err), detail: msg });
    }
  });

  /** How the last play of this item on this TV ended, for a page told "on its way" (it may take 2 minutes). */
  app.get<{ Querystring: { target?: string; key?: string } }>('/api/tvs/play-status', async (req) => playStatus(req.query.target ?? '', req.query.key ?? ''));

  /**
   * Beside the Watch on TV buttons, before any tap: is this title AV1 on a TV known not to play AV1 as it is
   * (tv/playcheck.ts)? Takes the item as the play takes it (`key`, or `q`). Never part of the play itself.
   */
  app.post<{ Body: { key?: string; q?: Q } }>('/api/tvs/play-check', async (req) => {
    const { playCheck } = await import('../tv/playcheck.ts');
    const p = plex();
    const b = req.body ?? {};
    const none = { readItem: async () => null };
    if (b.key && /^\d+$/.test(b.key)) return playCheck(state, p ?? none, b.key);
    // By the title's details: found in the index the Watch buttons already use. It is never built for this: none yet, not known.
    const q = b.q;
    return playCheck(state, p ?? none, async () => (p && q ? plexItemKeyIfIndexed(p, q) : null));
  });

  /** What is known about AV1 on the home's TVs, for the note in the lists of versions. From what is stored: Plex is not asked. */
  app.get('/api/tvs/av1', async () => {
    const { tvLessons } = await import('../tv/av1lesson.ts');
    const all = tvLessons(state);
    return { no: all.filter((x) => x.plays === 'no').map((x) => displayName(x.tv)), yes: all.filter((x) => x.plays === 'yes').length };
  });

  app.post('/api/tvs/discover', async () => ({ found: await discoverTvs(state) }));

  app.post<{ Params: { id: string }; Body: { name: string } }>('/api/tvs/:id/name', async (req) => {
    renameTv(state, req.params.id, req.body?.name ?? '');
    return { ok: true };
  });

  /** Starts pairing (or re-pairing with ?fresh=1); the TV list shows when it is accepted. */
  app.post<{ Params: { id: string }; Querystring: { fresh?: string } }>('/api/tvs/:id/pair', async (req, reply) => {
    try {
      startPairTv(state, req.params.id, req.query.fresh === '1', (m) => app.log.info(m));
      return { ok: true, started: true };
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Plays a movie/episode (by its details, or by its Plex key) on a TV; turns the TV on first if needed. */
  // `order`: the tap that asked (tv/playorders.ts): logged, played once, refused when over a minute old.
  app.post<{ Body: { target: string; key?: string; q?: Q; fromStart?: boolean; order?: unknown } }>('/api/tvs/play', async (req, reply) => {
    const b = req.body ?? ({} as { target: string });
    const r = await orders.run('tv', String(b.target ?? ''), readOrder(b, req.headers['user-agent']), () => playTv(b));
    return reply.code(r.code).send(r.body);
  });
  const playTv = async (b: { target: string; key?: string; q?: Q; fromStart?: boolean }): Promise<Answer & { key?: string | null }> => {
    const p = plex();
    if (!p) return { code: 400, body: { error: 'plex_not_connected' } };
    let key = b.key ?? null;
    let server: string | null = null;
    if (b.q) {
      const link = await plexLink(p, b.q).catch(() => null);
      if (!link) return { code: 404, body: { error: 'not_in_plex' } };
      key = link.key;
      server = link.server;
    }
    if (!key || !/^\d+$/.test(key)) return { code: 400, body: { error: 'bad_item' } };
    server ??= await p.machineId().catch(() => null);
    if (!server) return { code: 502, body: { error: 'plex_unreachable' }, key };
    // Undo (tv/undo.ts): Plex's mark of the title read and the record saved before the play goes out.
    const undoId = await undo.begin('tv', b.target, key, b.target.startsWith('plex:') ? false : null);
    try {
      // Turning a TV on and opening Plex can take two minutes — longer than a request may stay open
      // (remote access cuts it at ~100 s). After 20 s: answer "on its way"; it carries on by itself.
      // And as soon as the play starts turning the TV on: it is known then that it will take long.
      // A viewing is about to begin: "Recently watched" looks at Plex at once, not in up to a minute.
      lookSoon();
      // `fromStart`: the watch sheet's "From the start" (a title Plex has a position for); otherwise it goes on from there.
      // The subtitles' step (docs 8.20) is noted for the page as it goes (the entry is made by `trackPlay` just below,
      // before any await of the job can reach it).
      let subs: 'fixing' | 'done' | 'off' | null = null;
      const job = playOnTv(state, p, b.target, key, server, (m) => app.log.info(m), {
        fromStart: b.fromStart === true,
        subtitles: (x) => {
          subs = x;
          notePlaySubtitles(b.target, key!, x);
        },
      });
      job.catch((err) => app.log.info(`Watch on TV failed (${b.target}): ${err instanceof Error ? err.message : err}`));
      if (undoId) {
        undoJobs.set(undoId, job);
        // What Undo needs to know, saved as soon as it is known: the TV had to be turned on; the player it went to.
        const long = turningOn(b.target, job);
        long.then(() => undo.note(undoId, { wasOff: true }), () => {});
        job.then((d) => undo.note(undoId, { wasOff: d.woke, player: d.player }), () => {}).finally(() => setTimeout(() => undoJobs.delete(undoId), UNDO_KEEP_JOB_MS).unref?.());
      }
      // Only remembered, for the page to read how it ended (GET /api/tvs/play-status).
      trackPlay(b.target, key, job);
      // Answered at once too when the play waits for Plex to fix the subtitles (up to 30 s): rule 8, the page says why.
      const r = await answerSoon(job, 20_000, Promise.race([turningOn(b.target, job), fixingSubtitles(b.target, job)]));
      // The page is answered: Undo is offered for 10 seconds from now.
      const u = undo.opened(undoId);
      // The key goes back so the page can ask how it ended (it may have sent only the title's details).
      if (!r.done) return { code: 202, body: { ok: true, pending: true, key, ...(subs === 'fixing' ? { subtitles: 'fixing' } : {}), ...(u ? { undo: u } : {}) }, key };
      // The player's id stays in Core (Undo's own).
      return { code: 200, body: { ok: true, name: r.value.name, woke: r.value.woke, ...(subs === 'off' ? { subtitles: 'off' } : {}), ...(u ? { undo: u } : {}) }, key };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      app.log.info(`Watch on TV failed (${b.target}): ${msg}`);
      return { code: 502, body: { error: failCode(err), detail: msg }, key };
    }
  };

  /** Undo of a play (any way: a TV, an Apple TV, AirPlay, Google Cast), within its 10 seconds. Answers at once. */
  app.post<{ Body: { id?: unknown } }>('/api/play/undo', async (req, reply) => {
    const id = req.body?.id;
    if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) return reply.code(400).send({ ok: false, error: 'not_found' });
    const r = undo.undo(id);
    return r.ok ? r : reply.code(r.error === 'not_found' ? 404 : r.error === 'store_failed' ? 500 : 409).send(r);
  });
  /** How an Undo is going, for the bar that asked for it. */
  app.get<{ Params: { id: string } }>('/api/play/undo/:id', async (req, reply) => {
    const v = /^[0-9a-f]{16}$/.test(req.params.id) ? undo.view(req.params.id) : null;
    return v ?? reply.code(404).send({ error: 'not_found' });
  });
}
