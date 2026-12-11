import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Rule 6: "this engine is not answering" (engines/quick.ts) is told only to screens. This test is the list of
// everybody who may ask through the quick path; a new caller outside the page-loading GET routes fails it.

const SRC = path.join(import.meta.dirname, '..', 'src');
// A private site's own folder (sites/<name>/) is checked by the site's own tests: the shared list names no site.
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (path.relative(SRC, dir) === 'sites' ? [] : files(path.join(dir, e.name))) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');
const read = (name: string) => fs.readFileSync(path.join(SRC, name), 'utf8');

/** Who may name the quick path at all, and why. */
const ALLOWED: Record<string, string> = {
  'engines/quick.ts': 'the memory itself',
  'routes/library.ts': "the lists, a title's page and Home's list (GET only: checked below)",
  'routes/stack.ts': "the engines card, the VPN's line, Home's health and the torrent sites' cards (GET only: checked below)",
  'system/health.ts': "Home's health, only when the route hands it the memory (`page`); the Telegram alerts never do (checked below)",
  'server.ts': 'makes the one memory, hands it to those routes, and gives State now its list to say',
  'sites/site.ts': "the type of what routes/stack.ts hands a private site's own routes (its cards, GET only: the site's tests check them)",
  'routes/disks.ts': "a title's disk on its page: only the page's limit (QUICK_MS) and the test of an answer that did not come; it never reads the memory",
};

test('only the page-loading routes ask through the quick path: every file that names it is on the list', () => {
  const users = files(SRC)
    .filter((f) => /engines\/quick\.ts['"]|SilentEngines|EngineSilent/.test(fs.readFileSync(f, 'utf8')))
    .map(rel)
    .sort();
  assert.deepEqual(users, Object.keys(ALLOWED).sort());
});

test('in the route files the quick path is used only inside GET routes: no route that acts (POST, PUT, DELETE) asks through it', () => {
  // The page's helpers, each of which asks through the quick path.
  const quickCall = /\bask\.(quick|known|silent|request)\(|\bpageQueues?\(|\bdownloadsAnswer\(|\bpage:\s*ask\b/;
  for (const name of ['routes/library.ts', 'routes/stack.ts']) {
    const lines = read(name).split('\n');
    let method: string | null = null;
    let route = '';
    const users = new Map<string, string>();
    for (const line of lines) {
      const start = /^ {2}app\.(get|post|put|patch|delete)\b.*?'(\/[^']*)'/.exec(line);
      if (start) [method, route] = [start[1], start[2]];
      if (method && quickCall.test(line)) users.set(route, method);
      // A route's handler ends at the two-space closing line; helpers between routes are definitions, not calls.
      if (/^ {2}\}\);?$/.test(line) || (start && /\);$/.test(line) && !/\{$/.test(line))) method = null;
    }
    assert.ok(users.size > 0, `${name}: the routes that use the quick path were found`);
    const acting = [...users].filter(([, m]) => m !== 'get').map(([r, m]) => `${m.toUpperCase()} ${r}`);
    assert.deepEqual(acting, [], `${name}: a route that acts asks through the quick path`);
    if (name === 'routes/library.ts') assert.deepEqual([...users.keys()].sort(), ['/api/activity', '/api/library/:kind', '/api/movie/:id', '/api/show/:id']);
    // (Since the night of Nov 16 also the torrent sites' cards: each waited half a minute and more on a silent engine. A
    // private site's own cards are in its routes, sites/<name>/routes.ts, checked by its own tests.)
    else assert.deepEqual([...users.keys()].sort(), ['/api/health/summary', '/api/indexers', '/api/stack/status', '/api/vpn/status']);
  }
});

test("the health check asks through the quick path only for Home's route: every other caller gives it no memory", () => {
  const callers = files(SRC).filter((f) => /buildHealth\(\{/.test(fs.readFileSync(f, 'utf8')));
  const withPage = callers.filter((f) => /buildHealth\(\{[^)]*\bpage\b/.test(fs.readFileSync(f, 'utf8'))).map(rel);
  assert.deepEqual(withPage, ['routes/stack.ts']);
  assert.ok(callers.map(rel).includes('notify/notifier.ts'), 'the Telegram alerts were looked at');
});

test('the guards, the cleaner and the timers do not read the memory: none of them names it', () => {
  for (const name of ['engines/pause.ts', 'engines/stalled.ts', 'organize/cleanup.ts', 'system/migrate.ts', 'system/quietall.ts', 'system/viewing.ts', 'stack/watchdog.ts', 'stack/manager.ts', 'engines/arr.ts', 'engines/http.ts', 'engines/qbittorrent.ts'])
    assert.ok(!/quick\.ts|SilentEngines|EngineSilent/.test(read(name)), name);
});
