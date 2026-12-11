import type { FastifyInstance } from 'fastify';
import { OUTCOME_SHOWN_MS, type Outcomes } from '../system/outcomes.ts';

/**
 * The past outcomes the owner dismissed on the cards (system/outcomes.ts), so every device hides the same lines.
 * Both answer at once: one small read or write of the state store.
 */
export async function outcomeRoutes(app: FastifyInstance, opts: { outcomes: Outcomes; now?: () => number }) {
  const now = opts.now ?? Date.now;
  app.get('/api/outcomes', async () => ({ now: now(), shownMs: OUTCOME_SHOWN_MS, dismissed: opts.outcomes.list() }));
  app.post<{ Body: { id?: unknown; at?: unknown } }>('/api/outcomes/dismiss', async (req, reply) => {
    const r = opts.outcomes.dismiss(req.body?.id, req.body?.at);
    return r.ok ? r : reply.code(400).send(r);
  });
}
