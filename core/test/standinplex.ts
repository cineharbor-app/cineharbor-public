import http from 'node:http';
import { PlexClient, type PlexSection } from '../src/plex/plex.ts';

/** A stand-in Plex over a list of libraries: answers what the real one answers to the app's requests. */
export function standInPlex(sections: PlexSection[], o: { silent?: boolean; readMs?: number } = {}) {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    seen.push(`${req.method} ${u.pathname}`);
    if (o.silent) return void req.socket.destroy();
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && u.pathname === '/library/sections') {
      // The list as it is now; a slow Plex (`readMs`) answers it later, as a real one does under load.
      const list = JSON.stringify({ MediaContainer: { Directory: sections.map((s) => ({ key: s.key, title: s.title, type: s.type, agent: s.agent, Location: s.locations.map((path) => ({ path })) })) } });
      if (o.readMs) return void setTimeout(() => res.end(list), o.readMs);
      return void res.end(list);
    }
    const put = /^\/library\/sections\/(\w+)$/.exec(u.pathname);
    if (req.method === 'PUT' && put) {
      const s = sections.find((x) => x.key === put[1])!;
      s.locations = u.searchParams.getAll('location');
      return void res.end('{}');
    }
    if (req.method === 'GET' && /\/refresh$/.test(u.pathname)) return void res.end('{}');
    res.statusCode = 404;
    res.end('{}');
  });
  return {
    seen,
    /** From now on every read of the list is answered `ms` later. */
    slow: (ms: number) => void (o.readMs = ms),
    sections,
    start: async () => {
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      return new PlexClient('tok', 'cid', `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
    },
    stop: () => srv.close(),
  };
}
