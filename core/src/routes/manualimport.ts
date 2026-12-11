import type { FastifyInstance } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import { confirm, proposal, type ConfirmFile } from '../engines/manualimport.ts';
import { followPlaced, placeConfirm, placedPartly, placeProposal, type PlexAsk } from '../engines/placebytitle.ts';
import { followSeason, seasonProposal, seasonPutBack, seasonRunOf, type SeasonDeps } from '../engines/placeseason.ts';
import { shiftedOfShow } from '../engines/shiftedseasons.ts';

type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
const HASH = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

/**
 * "Add to the library" on a Home card that needs the owner's decision (engines/manualimport.ts): the proposal, then the
 * owner's OK. Both answer within the engine's time (the command is only sent; the engine imports in the background).
 */
export async function manualImportRoutes(app: FastifyInstance, opts: { stack: Pick<StackManager, 'engines'>; state: Store; plex?: PlexAsk; season?: () => SeasonDeps }) {
  const engineOf = (kind: 'movie' | 'tv') => (kind === 'tv' ? opts.stack.engines().sonarr : opts.stack.engines().radarr);
  app.get<{ Querystring: { kind?: string; hash?: string } }>('/api/import/proposal', async (req, reply) => {
    const { kind, hash } = req.query;
    if (!(kind === 'movie' || kind === 'tv') || !hash || !HASH.test(hash)) return reply.code(400).send({ error: 'bad_request' });
    return proposal(engineOf(kind), kind, hash);
  });
  app.post<{ Body: { kind?: string; hash?: string; files?: ConfirmFile[] } }>('/api/import/confirm', async (req, reply) => {
    const { kind, hash, files } = req.body ?? {};
    const okFiles = Array.isArray(files) && files.every((f) => f && typeof f.path === 'string' && (f.episodeIds === undefined || (Array.isArray(f.episodeIds) && f.episodeIds.every((n) => Number.isInteger(n) && n > 0))));
    if (!(kind === 'movie' || kind === 'tv') || !hash || !HASH.test(hash) || !okFiles) return reply.code(400).send({ error: 'bad_request' });
    const a = await confirm(engineOf(kind), opts.state, kind, hash, files, (m) => app.log.info(m));
    if (!a.ok) return reply.code(a.why === 'busy' || a.why === 'changed' ? 409 : a.why === 'unknown' || a.why === 'refused' ? 503 : 422).send({ error: a.why });
    return a;
  });
  // "Put each file in its own episode" (engines/placebytitle.ts): a show's pack numbered otherwise than the library.
  app.get<{ Querystring: { hash?: string } }>('/api/import/place', async (req, reply) => {
    const { hash } = req.query;
    if (!hash || !HASH.test(hash)) return reply.code(400).send({ error: 'bad_request' });
    return placeProposal(engineOf('tv'), hash, (m) => app.log.info(m), opts.plex, opts.state);
  });
  app.post<{ Body: { hash?: string; paths?: string[] } }>('/api/import/place', async (req, reply) => {
    const { hash, paths } = req.body ?? {};
    if (!hash || !HASH.test(hash) || !Array.isArray(paths) || !paths.every((x) => typeof x === 'string')) return reply.code(400).send({ error: 'bad_request' });
    const a = await placeConfirm(engineOf('tv'), opts.state, hash, paths, (m) => app.log.info(m), opts.plex);
    if (!a.ok) return reply.code(a.why === 'busy' || a.why === 'changed' ? 409 : a.why === 'unknown' || a.why === 'refused' ? 503 : 422).send({ error: a.why });
    // What came in is checked in the background (the answer does not wait for the engine's import).
    if ('files' in a && !a.already) void followPlaced(engineOf('tv'), opts.state, hash, undefined, { plex: opts.plex, log: (m) => app.log.info(m) }).catch((err: unknown) => app.log.warn(`Put each file in its own episode: the check failed (${err instanceof Error ? err.message : String(err)})`));
    return a;
  });
  // The same, from the show's page, for a season the shifted-seasons check names (engines/placeseason.ts): the season's
  // pack when it is still in the queue, else the library's own files (moved on their disk, never copied or deleted).
  const id = (x: unknown) => (typeof x === 'string' && /^\d{1,9}$/.test(x) ? Number(x) : null);
  const seasonOf = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 1 && x < 1000 ? x : typeof x === 'string' && /^\d{1,3}$/.test(x) && Number(x) >= 1 ? Number(x) : null);
  app.get<{ Params: { id: string } }>('/api/show/:id/shifted', async (req, reply) => {
    const seriesId = id(req.params.id);
    if (seriesId == null) return reply.code(400).send({ error: 'bad_request' });
    // Every file set aside in a season, from every run (engines/asidetrash.ts), with what its episode has now.
    const { asideList } = await import('../engines/asidetrash.ts');
    const [aeps, afiles] = opts.season ? await Promise.all([engineOf('tv').get<import('../engines/shiftedseasons.ts').LibEpisode[]>(`/episode?seriesId=${seriesId}`).catch(() => null), engineOf('tv').get<import('../engines/shiftedseasons.ts').EpisodeFile[]>(`/episodefile?seriesId=${seriesId}`).catch(() => null)]) : [null, null];
    const aread = Array.isArray(aeps) && Array.isArray(afiles) ? { eps: aeps, files: afiles } : null;
    const seasons = await shiftedOfShow(<T,>(p: string, ms?: number) => engineOf('tv').get<T>(p, ms), seriesId, undefined, opts.season?.().torrents, opts.plex);
    // A run's line stays on its season's card after the season is right again (what came of it).
    const runOf = (season: number) => {
      const r = seasonRunOf(opts.state, seriesId, season);
      // The files set aside by the owner's choice are not counted among the files put in place; each is named.
      const moved = r ? r.files.filter((f) => !f.aside) : [];
      return r ? { season, phase: r.phase, at: r.at, files: moved.length, bring: (r.bring ?? []).map((b) => ({ name: b.name, end: b.end ?? null })), placed: moved.filter((f) => f.end === 'placed' || f.end === 'moved').length, putBack: moved.filter((f) => f.end === 'putBack').length, held: r.files.filter((f) => f.end === 'held' || f.end === 'lost').length, why: r.why ?? null, aside: asideList(opts.state, aread, seriesId, season, Date.now()).map((x) => ({ ...x, returning: x.state === 'returning' })) } : null;
    };
    const known = new Set((seasons ?? []).map((s) => s.season));
    const runs = (opts.state.get<{ seriesId: number; season: number }[]>('library.seasonPlace') ?? []).filter((r) => r.seriesId === seriesId).map((r) => r.season);
    // The owner's OKs waiting for the engine (engines/seasonwait.ts): the season says what it waits for, or how it ended.
    const { waitViews } = await import('../engines/seasonwait.ts');
    // A download's files put in their own episodes that did not all come in (engines/placebytitle.ts): the season says it too.
    const partly = placedPartly(opts.state, seriesId);
    return { seasons: seasons ?? [], unknown: seasons == null, runs: [...new Set([...known, ...runs])].map(runOf).filter(Boolean), waits: waitViews(opts.state, seriesId, Date.now()), ...(partly.length ? { partly } : {}) };
  });
  // "Do not wait": the season's waiting OK ends; nothing was moved for it.
  app.post<{ Params: { id: string }; Body: { season?: number } }>('/api/show/:id/place/wait/cancel', async (req, reply) => {
    const seriesId = id(req.params.id);
    const season = seasonOf(req.body?.season);
    if (seriesId == null || season == null) return reply.code(400).send({ error: 'bad_request' });
    const { seasonWaitCancel } = await import('../engines/seasonwait.ts');
    const a = seasonWaitCancel(opts.state, seriesId, season, Date.now());
    if (!a.ok) return reply.code(a.why === 'gone' ? 404 : 409).send({ error: a.why });
    return a;
  });
  // The files the owner ticked to set aside: `aside` once per file (the sheet is asked again with each tick).
  const asideOf = (x: unknown): string[] | null => (x == null ? [] : typeof x === 'string' ? [x] : Array.isArray(x) && x.every((y) => typeof y === 'string') ? x : null);
  app.get<{ Params: { id: string }; Querystring: { season?: string; aside?: string | string[] } }>('/api/show/:id/place', async (req, reply) => {
    const seriesId = id(req.params.id);
    const season = seasonOf(req.query.season);
    const aside = asideOf(req.query.aside);
    if (seriesId == null || season == null || !opts.season || !aside) return reply.code(400).send({ error: 'bad_request' });
    return seasonProposal(opts.season(), seriesId, season, aside);
  });
  app.post<{ Params: { id: string }; Body: { season?: number; paths?: string[]; aside?: string[]; bring?: string[] } }>('/api/show/:id/place', async (req, reply) => {
    const seriesId = id(req.params.id);
    const season = seasonOf(req.body?.season);
    const paths = req.body?.paths;
    const aside = asideOf(req.body?.aside);
    // The episodes ticked to bring from a download (`<hash>/<file name>` each, as the sheet offered them).
    const bring = asideOf(req.body?.bring);
    if (seriesId == null || season == null || !opts.season || !aside || !bring || !Array.isArray(paths) || !paths.every((x) => typeof x === 'string')) return reply.code(400).send({ error: 'bad_request' });
    const deps = opts.season();
    // The engine at work for those episodes: the OK is kept as a waiting request and answered with what it waits for
    // (engines/seasonwait.ts); the season's tick carries it out once the engine is free.
    const { seasonConfirmOrWait } = await import('../engines/seasonwait.ts');
    const a = await seasonConfirmOrWait(deps, seriesId, season, paths, aside, bring);
    if (!a.ok) return reply.code(a.why === 'unknown' || a.why === 'refused' ? 503 : a.why === 'no_files' ? 422 : 409).send({ error: a.why });
    if ('waiting' in a) return a;
    // The engine's import is followed in the background (the answer does not wait for it).
    if (!a.already) void followSeason(deps, seriesId, season).catch((err: unknown) => app.log.warn(`Put each file in its own episode, from the library: the follow failed (${err instanceof Error ? err.message : String(err)})`));
    return a;
  });
  // "Bring it from the download" where the owner taps (engines/bringfrom.ts): what a season can bring now, and the tap.
  app.get<{ Params: { id: string }; Querystring: { season?: string } }>('/api/show/:id/bring', async (req, reply) => {
    const seriesId = id(req.params.id);
    const season = seasonOf(req.query.season);
    if (seriesId == null || season == null || !opts.season) return reply.code(400).send({ error: 'bad_request' });
    const { bringPlan, BRING_SEARCH_KEY } = await import('../engines/bringfrom.ts');
    const a = await bringPlan(opts.season(), seriesId, season);
    if (!a.ok) return reply.code(a.why === 'unknown' ? 503 : 422).send({ error: a.why });
    // "Download all missing" of this show on its way (bring first, then search): the season says so.
    const job = (opts.state.get<import('../engines/bringfrom.ts').BringSearch[]>(BRING_SEARCH_KEY) ?? []).filter((j) => j.seriesId === seriesId && j.phase !== 'done').sort((x, y) => y.at - x.at)[0];
    // With the whole-show pack's decision (packs first, engines/packsfirst.ts): looking, taken, or none (season by season).
    const pack = job?.showPack && ['looking', 'taking', 'taken', 'none'].includes(job.showPack.state) ? (job.showPack.state === 'taking' ? 'looking' : job.showPack.state) : null;
    return { ...a, search: job ? { phase: job.phase, brought: job.brought.length, searched: job.searched == null ? null : job.searched.length, pack } : null };
  });
  app.post<{ Params: { id: string }; Body: { season?: number; episodeIds?: unknown; via?: unknown } }>('/api/show/:id/bring', async (req, reply) => {
    const seriesId = id(req.params.id);
    const season = seasonOf(req.body?.season);
    const ids = req.body?.episodeIds;
    const via = req.body?.via === 'already' ? 'already' : 'episode';
    if (seriesId == null || season == null || !opts.season || !Array.isArray(ids) || !ids.length || !ids.every((n) => Number.isInteger(n) && n > 0)) return reply.code(400).send({ error: 'bad_request' });
    const { bringEpisodes } = await import('../engines/bringfrom.ts');
    const deps = opts.season();
    const a = await bringEpisodes(deps, seriesId, season, ids as number[], via);
    if (!a.ok) return reply.code(a.why === 'unknown' || a.why === 'refused' ? 503 : 409).send({ error: a.why });
    // The engine's import is followed in the background (the answer does not wait for it).
    if (!a.already) void followSeason(deps, seriesId, season).catch((err: unknown) => app.log.warn(`Bring from a download: the follow failed (${err instanceof Error ? err.message : String(err)})`));
    return a;
  });
  // "Bring them from the download" on a kept whole-show pack's card (engines/bringfrom.ts `startPackBring`): the pack's own
  // bring again, now (it ran by itself once already). Saved and answered at once (rule 8); a second tap adds nothing.
  app.post<{ Body: { hash?: unknown } }>('/api/series-packs/bring', async (req, reply) => {
    const hash = req.body?.hash;
    if (typeof hash !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(hash) || !opts.season) return reply.code(400).send({ error: 'bad_request' });
    const { startPackBring } = await import('../engines/bringfrom.ts');
    const a = startPackBring(opts.season() as never, hash);
    if (!a.ok) return reply.code(a.why === 'gone' ? 404 : 409).send({ error: a.why });
    void a.done.catch((err: unknown) => app.log.warn(`Bring from a download (a pack): failed (${err instanceof Error ? err.message : String(err)})`));
    return a.already ? { ok: true, already: true } : { ok: true };
  });
  // "Delete" of a file set aside (to a trash on the same disk, Undo, gone after 7 days) and "Use this one instead".
  const asideTap = (what: 'delete' | 'undo' | 'swap') =>
    async (req: { params: { id: string }; body?: { season?: number; at?: number; fileId?: number; unsure?: boolean } }, reply: import('fastify').FastifyReply) => {
      const seriesId = id(req.params.id);
      const season = seasonOf(req.body?.season);
      const { at, fileId } = req.body ?? {};
      if (seriesId == null || season == null || !opts.season || !Number.isInteger(at) || !Number.isInteger(fileId)) return reply.code(400).send({ error: 'bad_request' });
      const deps = opts.season();
      const t = await import('../engines/asidetrash.ts');
      const a = what === 'delete' ? await t.asideDelete(deps, seriesId, season, at!, fileId!) : what === 'undo' ? await t.asideUndo(deps, seriesId, season, at!, fileId!) : await t.asideSwap(deps, seriesId, season, at!, fileId!, req.body?.unsure === true);
      if (!a.ok) return reply.code(a.why === 'unknown' ? 503 : a.why === 'gone' ? 404 : 409).send({ error: a.why });
      if (what === 'swap') void followSeason(deps, seriesId, season).catch((err: unknown) => app.log.warn(`Use this one instead: the follow failed (${err instanceof Error ? err.message : String(err)})`));
      return a;
    };
  app.post<{ Params: { id: string }; Body: { season?: number; at?: number; fileId?: number } }>('/api/show/:id/aside/delete', asideTap('delete'));
  app.post<{ Params: { id: string }; Body: { season?: number; at?: number; fileId?: number } }>('/api/show/:id/aside/undo', asideTap('undo'));
  app.post<{ Params: { id: string }; Body: { season?: number; at?: number; fileId?: number } }>('/api/show/:id/aside/swap', asideTap('swap'));
  // "Put it back": a file set aside in a run returns to its old place, only when that place is free.
  app.post<{ Params: { id: string }; Body: { season?: number; at?: number; fileId?: number } }>('/api/show/:id/aside', async (req, reply) => {
    const seriesId = id(req.params.id);
    const season = seasonOf(req.body?.season);
    const { at, fileId } = req.body ?? {};
    if (seriesId == null || season == null || !opts.season || !Number.isInteger(at) || !Number.isInteger(fileId)) return reply.code(400).send({ error: 'bad_request' });
    const a = await seasonPutBack(opts.season(), seriesId, season, at!, fileId!);
    if (!a.ok) return reply.code(a.why === 'unknown' ? 503 : a.why === 'gone' ? 404 : 409).send({ error: a.why });
    return a;
  });
}
