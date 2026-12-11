import type { FastifyInstance } from 'fastify';
import type { StateStore } from '../discovery/candidates.ts';
import { changeViewingSettings, type SettingsStore } from '../settings.ts';
import { viewingStatus, type DoneLine, type WaitingFor, type WaitingLine } from '../system/viewing.ts';
import type { NewAfter, StartRefusal } from '../system/viewingjobs.ts';

type Reply = { code: (n: number) => { send: (b: unknown) => unknown } };

/**
 * A job tapped while someone watches: written down to start by itself after the viewing (system/viewingjobs.ts).
 * Waiting is not a failure: 200 with the entry's id, which the page follows. A full list: 409.
 */
export function heldAnswer(reply: Reply, hold: ((e: NewAfter) => { id: string }) | undefined, e: NewAfter) {
  if (!hold) return reply.code(409).send({ error: 'viewing_now' });
  try {
    return { ok: true, waiting: hold(e) };
  } catch (err) {
    return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Viewing mode's card and Home line. Both answers come from the store and Settings only: they never wait on
 * Plex or qBittorrent, so they answer while both are silent (and well within 100 s away from home).
 */
export async function viewingRoutes(
  app: FastifyInstance,
  opts: {
    state: StateStore;
    settings: SettingsStore;
    /** One more viewing round soon, in the background (never waited for). */
    poke: () => void;
    /** The jobs waiting for the viewing to end, and what became of those that waited (system/viewingjobs.ts). */
    lists?: () => { waiting: WaitingLine[]; done: DoneLine[]; waitingFor?: WaitingFor };
    /**
     * "Start now anyway" / "Don't start" on a waiting job: true when it was waiting (system/viewingjobs.ts). A
     * name from "Start now anyway": what else holds it (it stays on the list).
     */
    startNow?: (id: string) => Promise<boolean | StartRefusal>;
    cancel?: (id: string) => boolean;
  },
) {
  const { state, settings } = opts;
  const status = () => {
    const l = opts.lists?.() ?? { waiting: [], done: [] };
    return viewingStatus(state, settings, l.waiting, l.done, l.waitingFor ?? null);
  };

  app.get('/api/viewing', async () => status());

  // Any of { enabled, up, down }; only the fields sent are changed (a second device keeps the first one's).
  app.post('/api/viewing', async (req, reply) => {
    const r = changeViewingSettings(settings, req.body);
    if ('error' in r) return reply.code(400).send({ error: r.error });
    // Switched off: the speeds come back at the round this starts, not up to 30 s later.
    opts.poke();
    return status();
  });

  // Both answer at once: the entry is taken out in one synchronous step (a second tap, another device or the
  // list's own runner then finds nothing), and the job itself runs in the background. "Start now anyway" first
  // asks the engines whether they are ready (the same short question the runner asks).
  // "Anyway" overrides the viewing only: held by anything else, the job keeps waiting and the answer says by what.
  app.post<{ Params: { id: string } }>('/api/viewing/after/:id/start', async (req, reply) => {
    const r = (await opts.startNow?.(req.params.id)) ?? false;
    if (r === true) return { ok: true };
    if (r === false) return reply.code(404).send({ error: 'not_waiting' });
    return reply.code(409).send({ error: 'cannot_start_now', waitingFor: r });
  });
  app.post<{ Params: { id: string } }>('/api/viewing/after/:id/cancel', async (req, reply) =>
    opts.cancel?.(req.params.id) ? { ok: true } : reply.code(404).send({ error: 'not_waiting' }),
  );
}
