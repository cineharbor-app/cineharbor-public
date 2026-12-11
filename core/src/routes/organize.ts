import type { FastifyInstance } from 'fastify';
import type { Organizer } from '../organize/organizer.ts';
import { ViewingHeld, type NewAfter } from '../system/viewingjobs.ts';
import { heldAnswer } from './viewing.ts';

export async function organizeRoutes(app: FastifyInstance, opts: { organizer: Organizer; holdForViewing?: (e: NewAfter) => { id: string }; startedDirectly?: (job: 'organize') => void; suspicious?: () => Promise<unknown>; markOk?: (id: number) => void | Promise<void>; wrong?: (id: number, action: 'unsorted' | 'delete') => Promise<unknown>; refuse?: () => string | null }) {
  const { organizer } = opts;

  /** Imports whose file name hardly fits the title they got — worth checking. */
  app.get('/api/organize/suspicious', async () => (opts.suspicious ? opts.suspicious() : []));
  app.post<{ Body: { id: number; action?: 'unsorted' | 'delete' } }>('/api/organize/suspicious/wrong', async (req, reply) => {
    try {
      return { ok: true, ...((await opts.wrong?.(Number(req.body?.id), req.body?.action === 'delete' ? 'delete' : 'unsorted')) as object) };
    } catch (err) {
      // Refused because its title plays now: said as the plain removal says it, with the TV's name and its player.
      const p = err as Error & { tv?: string; player?: string };
      if (p instanceof Error && p.message === 'playing') return reply.code(409).send({ error: 'playing', tv: p.tv ?? '', player: p.player ?? '' });
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.post<{ Body: { id: number } }>('/api/organize/suspicious/ok', async (req) => {
    await opts.markOk?.(Number(req.body?.id));
    return { ok: true };
  });

  app.get('/api/organize/roots', async () => organizer.suggestRoots());
  app.get<{ Querystring: { path?: string } }>('/api/organize/browse', async (req) => organizer.browse(req.query.path));
  app.get('/api/organize/status', async () => organizer.status());
  // The review's number goes with its rows (same moment), for the page to send back with ticks and Apply.
  app.get('/api/organize/items', async (_req, reply) => reply.header('x-organize-gen', String(organizer.status().gen)).send(organizer.items()));
  app.get('/api/organize/report', async (_req, reply) =>
    reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('content-disposition', 'attachment; filename="cineharbor-organize-report.txt"')
      .send(organizer.report()));

  app.post<{ Body: { roots: string[] } }>('/api/organize/scan', async (req, reply) => {
    const roots = (req.body?.roots ?? []).filter(Boolean);
    if (!roots.length) return reply.code(400).send({ error: 'no_folders' });
    try {
      organizer.scan(roots);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      // busy: another job runs; anything else (a library folder, a folder not found) is a refusal of this scan.
      return reply.code(error === 'busy' ? 409 : 400).send({ error });
    }
    return { ok: true };
  });

  app.post<{ Body: { ids: number[]; selected: boolean; gen?: number } }>('/api/organize/select', async (req, reply) => {
    try {
      organizer.select(req.body.ids ?? [], !!req.body.selected, req.body.gen);
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
    return { ok: true };
  });

  app.post('/api/organize/reset', async (_req, reply) => {
    try {
      organizer.reset();
    } catch {
      return reply.code(409).send({ error: 'busy' });
    }
    return { ok: true };
  });

  app.post('/api/organize/reidentify', async (_req, reply) => {
    try {
      organizer.reidentify();
    } catch {
      return reply.code(409).send({ error: 'busy' });
    }
    return { ok: true };
  });

  app.post<{ Body: { gen?: number; ids?: number[] } | undefined }>('/api/organize/apply', async (req, reply) => {
    const gen = req.body?.gen;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : undefined;
    // Organize moves files by the paths it stored: not while a disk's name (and so every path) is changing.
    const refused = opts.refuse?.();
    if (refused) return reply.code(409).send({ error: refused });
    try {
      organizer.apply(gen, ids);
    } catch (err) {
      // Checked and written down in the same synchronous step: no viewing can end in between.
      if (err instanceof ViewingHeld) return heldAnswer(reply, opts.holdForViewing, { job: 'organize', ...(gen !== undefined ? { gen } : {}), ...(ids ? { ids } : {}) });
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
    // Started: an Apply that waited for the viewing is this very job, and leaves the list as started (in the
    // same synchronous step, so the list's runner cannot start it in between). Its failure must not turn a
    // started Apply into an error answer.
    try {
      opts.startedDirectly?.('organize');
    } catch {
      /* the entry stays, and is refused as "changed" or started by the runner */
    }
    return { ok: true };
  });
}

export async function cleanupRoutes(
  app: FastifyInstance,
  opts: {
    stack: import('../stack/manager.ts').StackManager;
    secrets: import('../secrets.ts').SecretsStore;
    settings: import('../settings.ts').SettingsStore;
    movesRunning?: () => boolean;
    /** Where a removal is written down until its folder is in the Trash. */
    state?: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
    /** Whether viewing mode holds heavy jobs now, and where a held tap is written down (system/viewingjobs.ts). */
    viewingHold?: () => boolean;
    holdForViewing?: (e: NewAfter) => { id: string };
  },
) {
  const { cleanupSuggestions, applyCleanup } = await import('../organize/cleanup.ts');
  const { librarySpace } = await import('../system/space.ts');
  // `free`: the main disk, as ever (an older page reads only that). `others`: the other library disks connected now.
  app.get('/api/cleanup/space', async () => librarySpace(opts.settings.get()));
  app.get('/api/cleanup/suggestions', async (_req, reply) => {
    try {
      return await cleanupSuggestions(opts.stack, opts.secrets);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.post<{ Body: { items: { kind: 'movie' | 'tv'; id: number }[] } }>('/api/cleanup/apply', async (req, reply) => {
    const items = req.body?.items ?? [];
    // Someone is watching: moving whole titles to the Trash is disk work during the film (maybe the very
    // title). Written down and done by itself after the viewing, when every title is checked again. A library
    // that is not set is refused now, as before.
    if (opts.settings.get().libraryRoot && items.length && opts.viewingHold?.()) return heldAnswer(reply, opts.holdForViewing, { job: 'cleanup', items: items.map((i) => ({ kind: i.kind === 'tv' ? 'tv' : 'movie', id: Number(i.id) })) });
    return applyCleanup(opts.stack, opts.settings, items, opts.movesRunning, opts.state);
  });
}
