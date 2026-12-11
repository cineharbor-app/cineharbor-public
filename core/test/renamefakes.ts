// A small world for the disk rename's tests: one Mac with its disks, the engines, the torrents, and a Plex that behaves
// as the design expects (or, by its `mode`, as it must not). Plex is a plain object that a real HTTP server can wrap
// (`plexServer`), so the same Plex is reached through the real PlexClient too.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PlexClient, type PlexSection } from '../src/plex/plex.ts';

export type PlexMode = 'move' | 'newpart' | 'newitem' | 'nothing' | 'drop_missing';

interface SimItem {
  ratingKey: string;
  type: 'movie' | 'episode';
  section: string;
  guid: string;
  addedAt: number;
  viewCount?: number;
  viewOffset?: number;
  lastViewedAt?: number;
  grandparentRatingKey?: string;
  parentRatingKey?: string;
  Media: { id: number; Part: { id: number; file: string; Stream?: { id: number; streamType: number; selected?: boolean }[] }[] }[];
}

export function plexSim(o: { exists: (f: string) => boolean; folderExists: (d: string) => boolean }) {
  let nextKey = 900;
  let nextPart = 9000;
  const sim = {
    mode: 'move' as PlexMode,
    prefs: { autoEmptyTrash: '1', FSEventLibraryUpdatesEnabled: '1', FSEventLibraryPartialScanEnabled: '1', ScheduledLibraryUpdatesEnabled: '1', other: 'x' } as Record<string, string>,
    sections: [] as PlexSection[],
    items: [] as SimItem[],
    parents: [] as { ratingKey: string; section: string; type: 2 | 3; addedAt: number; leafCount: number; viewedLeafCount: number }[],
    scanning: false,
    refreshed: [] as string[],
    puts: 0,
    deleted: [] as string[],
    /** Items Plex gives a new part beside the old one, whatever the mode (some of the owner's titles, Nov 26). */
    newPartFor: new Set<string>(),
    /** A scan of `folder` in a section: what the design calls Plex's "found again at another folder". */
    scan(section: string, folder?: string) {
      sim.refreshed.push(`${section}:${folder ?? '*'}`);
      const s = sim.sections.find((x) => x.key === section);
      if (!s) return;
      const inFolder = (f: string) => (folder ? f === folder || f.startsWith(`${folder}/`) : s.locations.some((l) => f.startsWith(`${l}/`)));
      for (const it of sim.items.filter((i) => i.section === section)) {
        for (const m of it.Media)
          for (const p of m.Part) {
            if (o.exists(p.file)) continue;
            // The file is gone from where Plex had it; is the same file (below the disk's name) under another folder of
            // the library now? Plex matches it there.
            const tail = (x: string) => x.replace(/^\/Volumes\/[^/]+/, '');
            const l = s.locations.find((x) => x !== p.file && tail(p.file).startsWith(`${tail(x)}/`) && o.exists(x + tail(p.file).slice(tail(x).length)) && inFolder(x + tail(p.file).slice(tail(x).length)));
            if (!l) continue;
            const nf = l + tail(p.file).slice(tail(l).length);
            const mode = sim.newPartFor.has(it.ratingKey) ? 'newpart' : sim.mode;
            if (mode === 'move' || mode === 'drop_missing') p.file = nf;
            else if (mode === 'newpart') {
              if (!m.Part.some((x) => x.file === nf)) m.Part.push({ id: nextPart++, file: nf });
            } else if (mode === 'newitem') {
              if (!sim.items.some((x) => x.Media.some((mm) => mm.Part.some((pp) => pp.file === nf)))) sim.items.push({ ...it, ratingKey: String(nextKey++), addedAt: Date.now() / 1000, viewCount: 0, Media: [{ id: nextPart++, Part: [{ id: nextPart++, file: nf }] }] });
            }
          }
      }
    },
    answer(method: string, url: URL): unknown {
      const p = url.pathname;
      if (method === 'GET' && p === '/:/prefs') return { MediaContainer: { Setting: Object.entries(sim.prefs).map(([id, value]) => ({ id, value })) } };
      if (method === 'PUT' && p === '/:/prefs') {
        for (const [k, v] of url.searchParams) sim.prefs[k] = v;
        return {};
      }
      if (method === 'GET' && p === '/library/sections') return { MediaContainer: { Directory: sim.sections.map((s) => ({ key: s.key, title: s.title, type: s.type, agent: s.agent, Location: s.locations.map((x) => ({ path: x })) })) } };
      const put = /^\/library\/sections\/(\w+)$/.exec(p);
      if (method === 'PUT' && put) {
        sim.puts++;
        const s = sim.sections.find((x) => x.key === put[1])!;
        const asked = url.searchParams.getAll('location');
        // A Plex that drops a folder that no longer exists on the Mac on such a change.
        s.locations = sim.mode === 'drop_missing' ? asked.filter((l) => o.folderExists(l)) : asked;
        return {};
      }
      const refresh = /^\/library\/sections\/(\w+)\/refresh$/.exec(p);
      if (refresh) {
        sim.scan(refresh[1], url.searchParams.get('path') ?? undefined);
        return {};
      }
      const all = /^\/library\/sections\/(\w+)\/all$/.exec(p);
      if (all) {
        const type = Number(url.searchParams.get('type'));
        if (type === 1 || type === 4) return { MediaContainer: { Metadata: sim.items.filter((i) => i.section === all[1] && (type === 1 ? i.type === 'movie' : i.type === 'episode')).map((i) => ({ ...i, Media: i.Media.map((m) => ({ id: m.id, Part: m.Part.map((x) => ({ id: x.id, file: x.file })) })) })) } };
        return { MediaContainer: { Metadata: sim.parents.filter((x) => x.section === all[1] && x.type === type) } };
      }
      const recent = /^\/library\/sections\/(\w+)\/recentlyAdded$/.exec(p);
      if (recent) return { MediaContainer: { Metadata: sim.items.filter((i) => i.section === recent[1]).sort((a, b) => b.addedAt - a.addedAt).slice(0, 50).map((i) => ({ ratingKey: i.ratingKey })) } };
      if (/\/onDeck$/.test(p)) return { MediaContainer: { Metadata: [] } };
      const meta = /^\/library\/metadata\/(\w+)$/.exec(p);
      if (meta) {
        const it = sim.items.find((i) => i.ratingKey === meta[1]) ?? sim.parents.find((x) => x.ratingKey === meta[1]);
        if (!it) throw Object.assign(new Error('404'), { status: 404 });
        return { MediaContainer: { Metadata: [it] } };
      }
      if (p === '/activities') return { MediaContainer: { Activity: sim.scanning ? [{ uuid: 'a1', type: 'library.update.section', progress: 40, cancellable: true }] : [] } };
      const act = /^\/activities\/(.+)$/.exec(p);
      if (method === 'DELETE' && act) {
        sim.scanning = false;
        return {};
      }
      throw Object.assign(new Error('404'), { status: 404 });
    },
  };
  return sim;
}
export type PlexSim = ReturnType<typeof plexSim>;

/** The sim as the rename's Plex side, without HTTP (fast). */
export function simSide(sim: PlexSim) {
  const call = async <T>(method: string, p: string): Promise<T> => sim.answer(method, new URL(p, 'http://x')) as T;
  return {
    sections: async () => ((await call<{ MediaContainer: { Directory: { key: string; title: string; type: string; agent?: string; Location: { path: string }[] }[] } }>('GET', '/library/sections')).MediaContainer.Directory.map((d) => ({ key: d.key, title: d.title, type: d.type, agent: d.agent, locations: d.Location.map((l) => l.path) }))),
    setFolders: async (s: PlexSection, locations: string[]) => void (await call('PUT', `/library/sections/${s.key}?${locations.map((l) => `location=${encodeURIComponent(l)}`).join('&')}`)),
    refreshSection: async (key: string, folder?: string) => void (await call('GET', `/library/sections/${key}/refresh${folder ? `?path=${encodeURIComponent(folder)}` : ''}`)),
    cancelActivity: async (uuid: string) => void (await call('DELETE', `/activities/${uuid}`)),
    prefs: async () => ({ ...sim.prefs }),
    setPrefs: async (v: Record<string, string>) => void Object.assign(sim.prefs, v),
    readLong: async <T>(p: string) => {
      try {
        return await call<T>('GET', p);
      } catch (err) {
        throw new Error(`HTTP 404 ${String(err)}`);
      }
    },
  };
}

/** The sim behind a real HTTP server, for the real PlexClient. */
export async function plexServer(sim: PlexSim) {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    try {
      res.end(JSON.stringify(sim.answer(req.method!, u) ?? {}));
    } catch {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const client = new PlexClient('tok', 'cid', `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  return { client, seen, stop: () => srv.close() };
}

/** A temp data and stack folder. */
export function folders() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rename-'));
  const dataDir = path.join(base, 'data');
  const stackDir = path.join(base, 'stack');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stackDir, { recursive: true });
  return { base, dataDir, stackDir };
}
