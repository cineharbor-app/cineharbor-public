import type { FastifyInstance } from 'fastify';
import type { LibraryMigration } from '../system/migrate.ts';
import type { LibraryShrink } from '../system/shrink.ts';
import { eraseActive, oldDiskOf } from '../system/diskeraserules.ts';
import { copyLimits } from '../system/movecap.ts';

export async function migrateRoutes(app: FastifyInstance, { migration, shrink, state, erasePending }: { migration: LibraryMigration; shrink: LibraryShrink; state?: { get: <T>(k: string) => T | null }; erasePending?: (mount: string) => Promise<boolean> }) {
  // `disk`: which library disk ("main" or a disk's slug); none, the main one, as before. Analysis only: nothing changes.
  const diskOf = (v: unknown) => (typeof v === 'string' && /^[a-z0-9-]{1,64}$/.test(v) ? v : 'main');
  app.get<{ Querystring: { disk?: string } }>('/api/library-size', async (req) => shrink.get(diskOf(req.query?.disk)));
  app.post<{ Body: { disk?: string } }>('/api/library-size/analyze', async (req) => {
    shrink.start(diskOf(req.body?.disk));
    return { ok: true };
  });
  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) => reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
  // While a disk is being erased nothing else changes which disks there are: a move does not start, try again or switch.
  const noErase = () => {
    if (state && eraseActive(state)) throw new Error('disk_erase_running');
  };
  // `oldDisk`: whether the old disk of a finished move was erased since ('erased'), or may have been ('maybe'), by
  // the erase's own record — worked out here each time, nothing is written into the move's record.
  // `limits`: what the copy holds downloads and uploads to while it copies (system/movecap.ts), for the card; null otherwise.
  app.get('/api/library-move', async () => {
    const st = await migration.status();
    return { ...st, oldDisk: state ? oldDiskOf(state, state.get<{ sourceUuid?: string }>('migrate')?.sourceUuid) : null, limits: state && st.phase === 'copying' ? copyLimits(state) : null };
  });
  app.post<{ Body: { target?: string } }>('/api/library-move/start', async (req, reply) => {
    try {
      noErase();
      const target = String(req.body?.target ?? '');
      // A disk whose erase was begun and never seen to end does not become the library's disk by a move either.
      const mount = /^\/Volumes\/[^/]+/.exec(target)?.[0];
      if (mount && erasePending && (await erasePending(mount).catch(() => true))) throw new Error('erase_pending');
      noErase();
      await migration.start(target);
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post('/api/library-move/switch', async (_req, reply) => {
    try {
      noErase();
      await migration.switchNow();
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post('/api/library-move/retry', async (_req, reply) => {
    try {
      noErase();
      await migration.retry();
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post('/api/library-move/cancel', async (_req, reply) => {
    try {
      migration.cancel();
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post('/api/library-move/dismiss', async () => {
    migration.dismiss();
    return { ok: true };
  });
}
