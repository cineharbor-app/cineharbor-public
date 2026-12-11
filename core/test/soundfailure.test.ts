// What the sound's pass keeps of a failure (plex/sound.ts): only the step and the kind ("HTTP 500", "timeout",
// "no answer"), never an error's own text — Plex's search address holds the title it looked for. Plex is a small
// HTTP server on this machine whose title search answers 500; the film engine is a fake. Made-up titles only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PlexClient } from '../src/plex/plex.ts';
import { PASS, SoundPass, type PassRecord } from '../src/plex/sound.ts';
import { soundSection } from '../src/system/diagnostics.ts';
import { HttpError } from '../src/engines/http.ts';

const TITLE = 'Zorblax Returns Made-Up';

async function plexOnThisMachine() {
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const path = req.url!.split('?')[0];
    if (path === '/hubs/search') {
      res.statusCode = 500;
      return res.end(`<html>Error while searching for ${TITLE}</html>`);
    }
    if (path === '/library/sections') return res.end(JSON.stringify({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Films', Location: [{ path: '/Volumes/Made Up/Movies' }] }] } }));
    if (path.startsWith('/library/sections/1/all')) return res.end(JSON.stringify({ MediaContainer: { Metadata: [] } }));
    if (path === '/status/sessions') return res.end(JSON.stringify({ MediaContainer: { size: 0 } }));
    if (path === '/') return res.end(JSON.stringify({ MediaContainer: { machineIdentifier: 'srv-1' } }));
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, close: () => srv.close() };
}

function makePass(base: string, radarr: (path: string) => Promise<unknown>) {
  const m = new Map<string, unknown>();
  const logs: string[] = [];
  const state = { get: <T,>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  const pass = new SoundPass({
    state: state as never,
    enabled: () => true,
    plex: () => new PlexClient('t', 'c', base),
    engines: () => ({ radarr: { get: radarr }, sonarr: { get: async () => [] } }) as never,
    ready: async () => true,
    watching: () => false,
    libraryRoot: () => '/lib',
    hostPath: (p) => p,
    log: (x) => logs.push(x),
  });
  pass.sleep = async () => {};
  return { pass, state, m, logs };
}

test('a title search Plex answers with 500 leaves the title nowhere: not in the stored record, the log or the report', async () => {
  const plex = await plexOnThisMachine();
  try {
    const p = makePass(plex.base, async () => [{ title: TITLE, year: 2020, tmdbId: 777001, movieFile: { id: 1, mediaInfo: { audioLanguages: 'fre/eng' } } }]);
    await p.pass.ask({ whole: true });
    const last = p.state.get<PassRecord>(PASS)!.last!;
    assert.equal(last.ended, 'failed');
    assert.equal(last.error, 'the finding in Plex: HTTP 500');
    const report = soundSection(p.state, true);
    for (const where of [JSON.stringify(p.m.get(PASS)), p.logs.join('\n'), report]) {
      assert.doesNotMatch(where, /Zorblax|Made-Up|hubs|127\.0\.0\.1|query/, where);
    }
    assert.match(report, /ended: failed — the finding in Plex: HTTP 500/);
    assert.ok(p.logs.some((l) => /\(failed: the finding in Plex: HTTP 500\)/.test(l)), p.logs.join('\n'));
  } finally {
    plex.close();
  }
});

test('an engine that fails keeps the step and its kind: a status, a timeout or no answer', async () => {
  const plex = await plexOnThisMachine();
  try {
    const kinds: [unknown, string][] = [
      [new HttpError(503, `Service ${TITLE}`, `http://127.0.0.1:7878/api/v3/movie?title=${encodeURIComponent(TITLE)}`), "the films' list: HTTP 503"],
      [Object.assign(new Error(`The operation was aborted due to timeout ${TITLE}`), { name: 'TimeoutError' }), "the films' list: timeout"],
      [new TypeError('fetch failed'), "the films' list: no answer"],
    ];
    for (const [err, kind] of kinds) {
      const p = makePass(plex.base, async () => {
        throw err;
      });
      await p.pass.ask({ whole: true });
      assert.equal(p.state.get<PassRecord>(PASS)!.last!.error, kind);
      assert.doesNotMatch(p.logs.join('\n'), /Zorblax|7878|title=/);
    }
  } finally {
    plex.close();
  }
});
