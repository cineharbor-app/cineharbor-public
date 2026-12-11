import type { FastifyInstance } from 'fastify';
import { compareNumbering, type EngineEp, type PlexShowAsk } from '../engines/numbering.ts';
import { orderConfirm, orderRunOf, orderTick, restorable, type OrderDeps } from '../engines/showorder.ts';
import { checkOf, checkShow, keepCheck, notRightShows, type Get } from '../engines/episodecheck.ts';
import type { TorrentAsk } from '../engines/placebytitle.ts';
import { checkHidden, hideCheck, hideNumbering, numberingHidden, showCheckAgain } from '../engines/showcards.ts';

type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };

/**
 * The show's page: how Plex numbers the show against the download program ("Count them the same way", "Put back Plex's
 * own numbering": engines/showorder.ts), and "Check every episode" (engines/episodecheck.ts). Every answer comes within
 * the request's time (a request away from home is cut at 100 s): Plex and the engine each have their limit, and the
 * numbering change itself runs on the server's tick.
 */
export async function numberingRoutes(app: FastifyInstance, opts: { get: () => Get; plex: () => PlexShowAsk | null; order: () => OrderDeps; state: Store; torrents?: TorrentAsk }) {
  const plexNow = opts.plex;
  const id = (x: unknown) => (typeof x === 'string' && /^\d{1,9}$/.test(x) ? Number(x) : null);
  const within = <T,>(p: Promise<T>, ms: number): Promise<T | 'late'> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), ms)));
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  };
  const runOut = (seriesId: number) => {
    const r = orderRunOf(opts.state, seriesId);
    return r ? { phase: r.phase, at: r.at, from: r.from, to: r.to, restore: !!r.restore, verdict: r.verdict ?? null, why: r.why ?? null, marksBack: r.marksBack ?? null, marksPending: !!r.marksPending, watchedSaved: r.marks.filter((m) => m.watched).length } : null;
  };

  app.get<{ Params: { id: string } }>('/api/show/:id/numbering', async (req, reply) => {
    const seriesId = id(req.params.id);
    if (seriesId == null) return reply.code(400).send({ error: 'bad_request' });
    // The owner's "Hide" (engines/showcards.ts), judged after every await (rule 3): a new run, or Plex counting otherwise again, brings the card back.
    const out = <T extends { differs: boolean; plex: string }>(a: T) => {
      const run = runOut(seriesId);
      return { ...a, run, canRestore: !!restorable(opts.state, seriesId), hidden: numberingHidden(opts.state, seriesId, run?.at ?? null, a.plex === 'read' ? a.differs : null) };
    };
    const plex = plexNow();
    if (!plex) return out({ plex: 'off', ordering: null, seasons: [], differs: false });
    const get = opts.get();
    const [series, eps] = await Promise.all([get<{ title?: string; year?: number; tvdbId?: number }>(`/series/${seriesId}`, 15_000).catch(() => null), get<EngineEp[]>(`/episode?seriesId=${seriesId}`, 15_000).catch(() => null)]);
    if (!series || !Array.isArray(eps)) return out({ plex: 'engineSilent', ordering: null, seasons: [], differs: false });
    const p = await within(plex({ tvdbId: series.tvdbId ?? null, title: series.title ?? null, year: series.year ?? null }).catch(() => 'late' as const), 25_000);
    if (p === 'late') return out({ plex: 'notKnown', ordering: null, seasons: [], differs: false });
    if (!p) return out({ plex: 'notInPlex', ordering: null, seasons: [], differs: false });
    const seasons = compareNumbering(eps, p).map((s) => ({ season: s.season, plex: s.plex, engine: s.engine, differs: s.differs, comparable: s.comparable }));
    return out({ plex: 'read', ordering: p.ordering ?? null, seasons, differs: seasons.some((s) => s.differs) });
  });

  // "Hide" on one of the show's two grey cards (engines/showcards.ts). Not while Plex is counting the show again: that card says what is going on.
  app.post<{ Params: { id: string }; Body: { card?: string } }>('/api/show/:id/cards/hide', async (req, reply) => {
    const seriesId = id(req.params.id);
    const card = req.body?.card;
    if (seriesId == null || (card !== 'numbering' && card !== 'check')) return reply.code(400).send({ error: 'bad_request' });
    if (card === 'check') {
      hideCheck(opts.state, seriesId, checkOf(opts.state, seriesId) ?? null, Date.now());
      return { ok: true };
    }
    const run = orderRunOf(opts.state, seriesId);
    if (run && run.phase !== 'done' && run.phase !== 'failed') return reply.code(409).send({ error: 'running' });
    hideNumbering(opts.state, seriesId, run?.at ?? null, Date.now());
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { restore?: boolean } }>('/api/show/:id/numbering', async (req, reply) => {
    const seriesId = id(req.params.id);
    if (seriesId == null) return reply.code(400).send({ error: 'bad_request' });
    const deps = opts.order();
    const a = await orderConfirm(deps, seriesId, req.body?.restore === true);
    if (!a.ok) return reply.code(a.why === 'plex_silent' || a.why === 'unknown' ? 503 : ['plex_off', 'not_in_plex', 'not_offered', 'nothing_to_restore'].includes(a.why) ? 422 : 409).send({ error: a.why });
    // Followed in the background: every 20 s for 25 minutes, then the server's tick every minute (rule 7: it has its limit).
    if (!a.already) {
      void (async () => {
        const until = Date.now() + 25 * 60_000;
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, 20_000).unref());
          await orderTick(opts.order());
          const r = orderRunOf(opts.state, seriesId);
          if (!r || r.phase === 'done' || r.phase === 'failed') return;
        }
      })().catch((err: unknown) => app.log.warn(`Plex numbering: the follow failed (${err instanceof Error ? err.message : String(err)})`));
    }
    return { ...a, run: runOut(seriesId) };
  });

  // "Check every episode": the last result, or (`fresh`) a new check now (read-only, about 40 s at most).
  app.get<{ Params: { id: string }; Querystring: { fresh?: string } }>('/api/show/:id/episodes-check', async (req, reply) => {
    const seriesId = id(req.params.id);
    if (seriesId == null) return reply.code(400).send({ error: 'bad_request' });
    if (req.query.fresh !== '1') {
      const kept = checkOf(opts.state, seriesId) ?? null;
      return { check: kept, hidden: checkHidden(opts.state, seriesId, kept) };
    }
    const c = await checkShow(opts.get(), plexNow(), seriesId, { torrents: opts.torrents ?? null });
    if (!c) return reply.code(503).send({ error: 'unknown' });
    keepCheck(opts.state, c);
    // The owner asked for this check himself: he sees it, even if he had hidden the card.
    showCheckAgain(opts.state, seriesId);
    return { check: c, hidden: false };
  });

  // The TV Shows list's small mark: the shows whose last check found something not right.
  // A show whose check card the owner hid loses its mark too, until a later check brings the card back.
  app.get('/api/episode-check/marks', async () => ({ ids: notRightShows(opts.state).filter((sid) => !checkHidden(opts.state, sid, checkOf(opts.state, sid) ?? null)) }));
}
