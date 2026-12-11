import type { FastifyInstance } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import { shareFirstListed, shareTitle, type ShareAnswer } from '../engines/sharemagnet.ts';

type Rec = { downloadId?: string; movieId?: number; episodeId?: number; date?: string };

/** The time a page waits for each engine here: the share is asked by a tap, and away from home a request is cut at 100 s. */
const ASK_MS = 15_000;

/**
 * "Share" on a title's page (a film, or one episode): GET /api/share?kind=movie&id=… or ?kind=tv&id=<show>&episodeId=….
 * Answered only when tapped, never with the page: it asks qBittorrent about the torrent each time. The hashes known
 * for the title are its download now (the engine's queue), then the downloads it was imported from (the engine's
 * history, newest first); the first one qBittorrent still has is the one shared, if it is not private
 * (engines/sharemagnet.ts). Nothing here is logged: the answer holds the magnet.
 */
export async function shareRoutes(app: FastifyInstance, opts: { stack: Pick<StackManager, 'engines'> }) {
  app.get<{ Querystring: { kind?: string; id?: string; episodeId?: string } }>('/api/share', async (req, reply) => {
    const { kind } = req.query;
    const id = Number(req.query.id);
    const episodeId = Number(req.query.episodeId);
    if (!(kind === 'movie' || kind === 'tv') || !Number.isInteger(id) || id <= 0 || (kind === 'tv' && (!Number.isInteger(episodeId) || episodeId <= 0))) return reply.code(400).send({ error: 'bad_request' });
    const e = opts.stack.engines();
    const newest = (rs: Rec[]) => [...rs].sort((a, b) => Date.parse(b.date ?? '') - Date.parse(a.date ?? '') || 0);
    let title: string;
    let lists: (Rec[] | null)[];
    if (kind === 'movie') {
      const [m, queue, history] = await Promise.all([
        e.radarr.get<{ title: string; year?: number }>(`/movie/${id}`, ASK_MS).catch(() => null),
        e.radarr.get<{ records: Rec[] }>(`/queue?pageSize=200&movieIds=${id}`, ASK_MS).then((q) => q.records.filter((r) => r.movieId === id), () => null),
        e.radarr.get<Rec[]>(`/history/movie?movieId=${id}`, ASK_MS).then((h) => newest(h), () => null),
      ]);
      if (!m) return { ok: false, why: 'unknown' } satisfies ShareAnswer;
      title = shareTitle({ kind: 'movie', title: m.title, year: m.year });
      lists = [queue, history];
    } else {
      const [s, ep, queue, history] = await Promise.all([
        e.sonarr.get<{ title: string }>(`/series/${id}`, ASK_MS).catch(() => null),
        e.sonarr.get<{ seriesId: number; seasonNumber: number; episodeNumber: number; title?: string }>(`/episode/${episodeId}`, ASK_MS).catch(() => null),
        e.sonarr.get<{ records: Rec[] }>(`/queue?pageSize=500&seriesIds=${id}`, ASK_MS).then((q) => q.records.filter((r) => r.episodeId === episodeId), () => null),
        e.sonarr.get<{ records: Rec[] }>(`/history?episodeId=${episodeId}&pageSize=50&sortKey=date&sortDirection=descending`, ASK_MS).then((h) => newest(h.records), () => null),
      ]);
      if (!s || !ep) return { ok: false, why: 'unknown' } satisfies ShareAnswer;
      // An episode of another show: a page that asks this is wrong, and nothing is shared.
      if (ep.seriesId !== id) return reply.code(400).send({ error: 'bad_request' });
      title = shareTitle({ kind: 'tv', title: s.title, season: ep.seasonNumber, episode: ep.episodeNumber, episodeTitle: ep.title });
      lists = [queue, history];
    }
    const hashes = lists.flatMap((l) => l ?? []).flatMap((r) => (r.downloadId ? [r.downloadId] : []));
    // No hash known while a list did not answer: whether a torrent exists is not known.
    if (!hashes.length) return { ok: false, why: lists.some((l) => l === null) ? 'unknown' : 'gone' } satisfies ShareAnswer;
    const a = await shareFirstListed(e.qbit, hashes, title);
    // None of those still there, while a list did not answer: the one it did not name may be. Not known.
    return !a.ok && a.why === 'gone' && lists.some((l) => l === null) ? ({ ok: false, why: 'unknown' } satisfies ShareAnswer) : a;
  });
}
