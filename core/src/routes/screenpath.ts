import type { FastifyInstance } from 'fastify';
import { READ_WORDS, type ScreenPaths } from '../tv/screenpath.ts';

/**
 * The path to the screen (screen-path-1; tv/screenpath.ts): each player's LG TV, input and switcher port, the
 * switchers, a TV's inputs read from it, and each player's last walk for the line under the watch button. No answer
 * carries a switcher adapter's address. The log names the route, never the player's key.
 */
export const screenPathLogSerializers = { req: (req: { method?: string; routeOptions?: { url?: string } }) => `${req.method ?? ''} ${req.routeOptions?.url ?? '/api/screen/(…)'}` };

export async function screenPathRoutes(app: FastifyInstance, opts: { paths: ScreenPaths; players?: () => { key: string; name: string | null }[] }) {
  const p = opts.paths;
  const device = (s: string) => (/^(atv|cast)-[0-9a-f]{12}$/.test(s) ? s : null);

  app.get('/api/screen', async () => ({
    paths: p.paths(),
    switchers: p.switchers().map((s) => ({ id: s.id, name: s.name, kind: s.kind, ports: s.ports, wired: !!(s.kind === 'aten_vs' && s.host && s.tcpPort), tv: s.tv ?? null, input: s.input ?? null, inputLabel: s.inputLabel ?? null, inputByHand: !!s.inputByHand, portNames: s.portNames ?? {} })),
    // The players a port can be linked to (an Apple TV's card, a Google Cast device): their keys and names only.
    players: opts.players?.() ?? [],
    tvs: p.tvs(),
    walks: p.walks(),
  }));
  // Reads the TV (14 s at most; one read per TV at a time): its inputs with its own labels; else null and why, which
  // the log says in fixed words (never the TV's name or address).
  app.get<{ Params: { tv: string } }>('/api/screen/inputs/:tv', async (req) => {
    const r = await p.inputs(req.params.tv);
    if (r.ok) return { inputs: r.inputs };
    req.log.info(`A TV's inputs not read: ${READ_WORDS[r.why]}`);
    return { inputs: null, why: r.why };
  });
  app.put<{ Params: { device: string }; Body: Record<string, unknown> }>('/api/screen/path/:device', async (req, reply) => {
    const d = device(req.params.device);
    if (!d) return reply.code(400).send({ ok: false, error: 'bad_device' });
    const r = p.set(d, req.body ?? {});
    return r.ok ? r : reply.code(400).send(r);
  });
  app.delete<{ Params: { device: string } }>('/api/screen/path/:device', async (req, reply) => {
    const d = device(req.params.device);
    if (!d) return reply.code(400).send({ ok: false, error: 'bad_device' });
    return p.remove(d);
  });
  app.post<{ Body: Record<string, unknown> }>('/api/screen/switchers', async (req, reply) => {
    const r = p.addSwitcher(req.body ?? {});
    return r.ok ? r : reply.code(400).send(r);
  });
  app.delete<{ Params: { id: string } }>('/api/screen/switchers/:id', async (req) => p.removeSwitcher(req.params.id));
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/screen/switchers/:id', async (req, reply) => {
    const r = p.updateSwitcher(req.params.id, req.body ?? {});
    return r.ok ? r : reply.code(r.error === 'switcher_unknown' ? 404 : 400).send(r);
  });
  app.put<{ Params: { id: string; port: string }; Body: Record<string, unknown> }>('/api/screen/switchers/:id/ports/:port', async (req, reply) => {
    const r = p.namePort(req.params.id, Number(req.params.port), req.body ?? {});
    return r.ok ? r : reply.code(r.error === 'switcher_unknown' ? 404 : 400).send(r);
  });
  // The switcher's remote: a tap on a port (answered at once; the walk runs behind it, its end read below).
  app.post<{ Params: { id: string; port: string } }>('/api/screen/switchers/:id/press/:port', async (req, reply) => {
    const r = p.pressPort(req.params.id, Number(req.params.port));
    return r.ok ? r : reply.code(r.error === 'switcher_unknown' ? 404 : r.error === 'busy' ? 409 : 400).send(r);
  });
  app.get<{ Params: { id: string } }>('/api/screen/switchers/:id/walk', async (req) => ({ walk: p.portWalk(req.params.id) }));
  app.get<{ Params: { device: string } }>('/api/screen/walk/:device', async (req, reply) => {
    const d = device(req.params.device);
    if (!d) return reply.code(400).send({ error: 'bad_device' });
    return { walk: p.lastWalk(d), path: !!p.paths()[d] };
  });
}
