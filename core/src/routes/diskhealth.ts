import type { FastifyInstance } from 'fastify';
import { diskLog } from '../system/disklog.ts';
import { markSeen } from '../system/disksigns.ts';

/**
 * "I saw it" on a line of the two certain disk signs (system/disksigns.ts). It answers at once and asks nobody: a
 * second tap, a second device, a line already gone, or no watch at all (not a Mac) are all answered ok. The watch is
 * read when a request comes (it is made in index.ts, after the server is built).
 */
export async function diskHealthRoutes(app: FastifyInstance, opts: { now?: () => number } = {}) {
  app.post('/api/health/disk-sign/seen', async (req, reply) => {
    const key = (req.body as { key?: unknown } | null)?.key;
    if (typeof key !== 'string' || !/^[0-9a-f]{16}:(surface|structure)$/.test(key)) return reply.code(400).send({ error: 'bad_key' });
    const w = diskLog.instance;
    if (w) markSeen(w.db, key, (opts.now ?? Date.now)());
    return { ok: true };
  });
}
