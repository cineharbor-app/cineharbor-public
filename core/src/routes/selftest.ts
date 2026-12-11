import type { FastifyInstance } from 'fastify';
import { wayVerdict, type SelfTest, type Screen } from '../tv/selftest.ts';

type Film = { key: string; title: string; minutes: number };

/**
 * Settings → "Test every way to watch" (tv/selftest.ts): the screens to choose from (each TV with the players that
 * reach it), the films to choose the test title from, the run now and the last run of each screen. Every answer is at
 * once (rule 8): the run goes on in the background, and the films are read from Plex behind the first ask.
 */
export async function selfTestRoutes(app: FastifyInstance, opts: { test: SelfTest; screens: () => Screen[]; films: () => Promise<Film[] | null> }) {
  let films: { at: number; list: Film[] } | null = null;
  let loading: Promise<void> | null = null;
  const loadFilms = () => {
    if (loading || (films && Date.now() - films.at < 10 * 60_000)) return;
    loading = opts
      .films()
      .then((list) => void (list && (films = { at: Date.now(), list })))
      .catch(() => {})
      .finally(() => (loading = null));
  };
  app.get('/api/selftest', async () => {
    loadFilms();
    const v = opts.test.view();
    const list = films?.list ?? null;
    const chosen = v.title;
    const title = chosen ? (list?.find((f) => f.key === chosen) ?? { key: chosen, title: null, minutes: null }) : (list?.[0] ?? null);
    return {
      screens: opts.screens().map((s) => ({ id: s.id, kind: s.kind, name: s.name, noPath: !!s.noPath, ways: s.ways.map((w) => ({ device: w.device, kind: w.kind, way: w.way, name: w.name })) })),
      films: list,
      title,
      chosen: !!chosen,
      running: v.running,
      // Each way's verdict by Core's rules (works / does not work / not known, and the extras that failed or could not
      // be checked), so the card says exactly what the report says.
      lasts: Object.fromEntries(Object.entries(v.lasts).map(([k, l]) => [k, { ...l, results: l.results.map((r) => ({ ...r, ...wayVerdict(r) })) }])),
    };
  });
  app.post<{ Body: { key?: unknown } }>('/api/selftest/title', async (req, reply) => {
    const r = await opts.test.chooseTitle(req.body?.key ?? null);
    return r.ok ? r : reply.code(r.error === 'running' ? 409 : 400).send(r);
  });
  app.post<{ Body: { screen?: unknown; anyway?: unknown } }>('/api/selftest/start', async (req, reply) => {
    // `anyway`: the owner's "go on anyway" when the TV shows something else.
    const r = await opts.test.start(req.body?.screen, req.body?.anyway === true);
    return r.ok ? r : reply.code(r.error === 'busy' ? 409 : 400).send(r);
  });
  app.post('/api/selftest/cancel', async () => opts.test.cancel());
  // The owner's "Stop putting back": the run ends now, saying what was not put back; a new run may start.
  app.post('/api/selftest/stop-back', async () => opts.test.stopPuttingBack());
  // The owner's "I checked it" for a sound the last run on a screen may have left off: a new run is no longer held.
  app.post<{ Body: { screen?: unknown } }>('/api/selftest/checked-sound', async (req) => opts.test.checkedSound(req.body?.screen));
  // The owner's "Turn it off" for a TV the test turned on (only while it shows the test's input or Plex).
  app.post<{ Body: { tv?: unknown } }>('/api/selftest/turn-off', async (req) => opts.test.turnOff(req.body?.tv));
}
