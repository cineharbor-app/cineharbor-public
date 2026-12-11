import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// A move in Home's list (POST /api/queue/move). qBittorrent takes the move at once, but its list can go on showing
// the old places for a moment (it refreshes its own list every second or two): Core answers once the list shows the
// move, for at most three seconds, and says whether it was seen. What qBittorrent is asked is the same as before.
// The download program here is a stand-in whose list stays old for the first reads after a move.

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-queuemove-'));
const { libraryRoutes } = await import('../src/routes/library.ts');
const { HttpError } = await import('../src/engines/http.ts');

const LIB = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-queuemove-lib-'));
const h = (c: string) => c.repeat(40);
const A = h('a');
const B = h('b');
const C = h('c');
const D = h('d');
const E = h('e');
type Where = 'top' | 'bottom' | 'up' | 'down';

/**
 * qBittorrent as far as a move needs it: its queue in order (place 1 first) and one torrent that only seeds (place 0).
 * After a move its list goes on showing the old places for `lag` reads (Infinity: never shows it). `read` says how a
 * read goes: 'ok', 'fail' (an error), 'hang' (no answer at all), by its number (1 = the first read).
 */
function qbit(order: string[], o: { lag?: number; read?: (n: number) => 'ok' | 'fail' | 'hang'; refuse?: boolean } = {}) {
  let real = [...order];
  let shown = [...order];
  let stale = 0;
  const f = {
    reads: 0,
    moves: [] as { hash: string | string[]; where: Where }[],
    /** The places in the last list Core was given (before any read: the list as it stood). */
    lastShown: [...order],
    torrents: async () => {
      f.reads++;
      const how = o.read?.(f.reads) ?? 'ok';
      if (how === 'hang') return new Promise<never>(() => {});
      if (how === 'fail') throw new Error('connect ECONNREFUSED');
      if (stale > 0) stale--;
      else shown = [...real];
      f.lastShown = [...shown];
      return [...shown.map((hash, i) => ({ hash, priority: i + 1, state: 'downloading' })), { hash: h('f'), priority: 0, state: 'uploading' }];
    },
    move: async (hash: string | string[], where: Where) => {
      f.moves.push({ hash, where });
      if (o.refuse) throw new HttpError(409, 'Torrent queueing must be enabled', 'http://qbittorrent:8080/api/v2/torrents/topPrio');
      const asked = new Set((Array.isArray(hash) ? hash : [hash]).map((x) => x.toLowerCase()));
      const mine = real.filter((x) => asked.has(x));
      const rest = real.filter((x) => !asked.has(x));
      if (where === 'top') real = [...mine, ...rest];
      else if (where === 'bottom') real = [...rest, ...mine];
      else {
        // One place each, as libtorrent does: up from the front, down from the back; one never passes another asked one.
        const r = [...real];
        const idx = where === 'up' ? r.map((_, i) => i) : r.map((_, i) => r.length - 1 - i);
        for (const i of idx) {
          const j = where === 'up' ? i - 1 : i + 1;
          if (asked.has(r[i]) && j >= 0 && j < r.length && !asked.has(r[j])) [r[i], r[j]] = [r[j], r[i]];
        }
        real = r;
      }
      stale = o.lag ?? 0;
    },
  };
  return f;
}

async function server(q: ReturnType<typeof qbit>) {
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (s: string) => void lines.push(JSON.parse(s).msg) } } });
  const stack = { engines: () => ({ qbit: q }) };
  await libraryRoutes(app as never, {
    stack: stack as never,
    discovery: {} as never,
    db: {} as never,
    priority: { request() {} } as never,
    settings: { get: () => ({ libraryRoot: LIB }) } as never,
  });
  return { app, lines: () => lines.filter((l) => /move/i.test(l)) };
}

async function move(q: ReturnType<typeof qbit>, body: Record<string, unknown>) {
  const s = await server(q);
  const t0 = Date.now();
  // An answer that does not come within 6 s fails here, by name, rather than hanging the run (the limit is 3 s).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('no answer within 6 s: the wait has no limit')), 6000)));
  const res = await Promise.race([s.app.inject({ method: 'POST', url: '/api/queue/move', payload: body }), late]).finally(() => clearTimeout(timer));
  const ms = Date.now() - t0;
  await s.app.close();
  return { res, body: res.json() as { ok?: boolean; seen?: boolean; error?: string }, ms, lines: s.lines() };
}

test('a move to the top answers once qBittorrent’s list shows it first, not while the list still shows the old place', async () => {
  const q = qbit([A, B, C], { lag: 3 });
  const { res, body, ms, lines } = await move(q, { hash: C, where: 'top' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(body, { ok: true, seen: true });
  assert.equal(q.lastShown[0], C, 'the list Core last read shows the moved one first');
  // The same request as before: one move, the hash and the place asked.
  assert.deepEqual(q.moves, [{ hash: [C], where: 'top' }]);
  assert.ok(ms < 3000, `answered in ${ms} ms`);
  assert.deepEqual(lines, [], 'a move that was seen writes no line');
});

test('a whole show moved to the bottom is seen once all of it is last; one place up once one of them moved', async () => {
  const q = qbit([A, B, C, D, E], { lag: 2 });
  const down = await move(q, { hashes: [A, C], where: 'bottom' });
  assert.deepEqual(down.body, { ok: true, seen: true });
  assert.deepEqual(q.lastShown.slice(-2).sort(), [A, C].sort());
  assert.deepEqual(q.moves, [{ hash: [A, C], where: 'bottom' }]);
  // Now B D E A C: A and C one place up.
  const up = await move(q, { hashes: [A, C], where: 'up' });
  assert.deepEqual(up.body, { ok: true, seen: true });
  assert.deepEqual(q.lastShown, [B, D, A, C, E]);
});

test('a move qBittorrent’s list never shows answers within three seconds, says it was not seen, and writes one line with the time waited', async () => {
  const q = qbit([A, B, C], { lag: Infinity });
  const { body, ms, lines } = await move(q, { hash: C, where: 'top' });
  assert.deepEqual(body, { ok: true, seen: false }, 'still ok: the move was taken');
  assert.ok(ms >= 2700 && ms < 3800, `answered after ${ms} ms (the limit is 3 s)`);
  // Read again every 300 ms meanwhile (about ten reads after the one before the move), not without a pause.
  assert.ok(q.reads >= 6 && q.reads <= 12, `${q.reads} reads`);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /\b(2[7-9]|3[0-7])\d\d ms\b/, 'the line says how long was waited');
  assert.deepEqual(q.moves, [{ hash: [C], where: 'top' }]);
});

test('a move with nothing to change (already first, already last) answers at once, with nothing waited for', async () => {
  for (const [hash, where] of [[A, 'top'], [A, 'up'], [C, 'bottom'], [C, 'down']] as const) {
    const q = qbit([A, B, C], { lag: Infinity });
    const { body, ms, lines } = await move(q, { hash, where });
    assert.deepEqual(body, { ok: true, seen: true }, where);
    assert.ok(ms < 250, `${where}: answered in ${ms} ms`);
    assert.equal(q.reads, 1, `${where}: only the read before the move`);
    assert.deepEqual(q.moves, [{ hash: [hash], where }], `${where}: asked as before`);
    assert.deepEqual(lines, []);
  }
  // A whole show already at the top.
  const q = qbit([A, B, C], { lag: Infinity });
  const { body, ms } = await move(q, { hashes: [B, A], where: 'top' });
  assert.deepEqual(body, { ok: true, seen: true });
  assert.ok(ms < 250, `answered in ${ms} ms`);
});

test('a list that cannot be read before the move: the move is asked as before and nothing is waited for', async () => {
  const q = qbit([A, B, C], { lag: Infinity, read: (n) => (n === 1 ? 'fail' : 'ok') });
  const { body, ms } = await move(q, { hash: C, where: 'top' });
  assert.deepEqual(body, { ok: true, seen: false });
  assert.deepEqual(q.moves, [{ hash: [C], where: 'top' }]);
  assert.equal(q.reads, 1);
  assert.ok(ms < 250, `answered in ${ms} ms`);
});

test('a list that does not answer before the move: the move is still asked, and the answer comes within three seconds', async () => {
  const q = qbit([A, B, C], { read: (n) => (n === 1 ? 'hang' : 'ok') });
  const { body, ms } = await move(q, { hash: C, where: 'top' });
  assert.deepEqual(body, { ok: true, seen: false });
  assert.deepEqual(q.moves, [{ hash: [C], where: 'top' }]);
  assert.ok(ms < 3800, `answered after ${ms} ms`);
});

test('a list that cannot be read after the move ends the wait at once: the move stands, not seen', async () => {
  const q = qbit([A, B, C], { lag: Infinity, read: (n) => (n === 1 ? 'ok' : 'fail') });
  const { body, ms } = await move(q, { hash: C, where: 'top' });
  assert.deepEqual(body, { ok: true, seen: false });
  assert.equal(q.reads, 2, 'one read before, one after');
  assert.ok(ms < 1000, `answered after ${ms} ms`);
});

test('a list that does not answer after the move does not hold the answer past three seconds', async () => {
  const q = qbit([A, B, C], { lag: Infinity, read: (n) => (n === 1 ? 'ok' : 'hang') });
  const { body, ms, lines } = await move(q, { hash: C, where: 'top' });
  assert.deepEqual(body, { ok: true, seen: false });
  assert.ok(ms >= 2700 && ms < 3800, `answered after ${ms} ms`);
  assert.equal(lines.length, 1);
});

test('a move of something that is not in the line (not listed, or only seeding) is asked as before and answers "not seen" at once', async () => {
  for (const hash of [D, h('f')]) {
    const q = qbit([A, B, C], { lag: 3 });
    const { body, ms } = await move(q, { hash, where: 'top' });
    assert.deepEqual(body, { ok: true, seen: false }, 'nothing of it is in the line: there is nothing to watch, and nothing was seen');
    assert.deepEqual(q.moves, [{ hash: [hash], where: 'top' }]);
    assert.equal(q.reads, 1, 'the list is read once, before the move');
    assert.ok(ms < 1500, `answered in ${ms} ms`);
  }
});

test('to the top from the second place, and to the bottom from the place before the last, wait for the list like any other move', async () => {
  const up = qbit([A, B, C], { lag: 3 });
  const top = await move(up, { hash: B, where: 'top' });
  assert.deepEqual(top.body, { ok: true, seen: true });
  assert.equal(up.lastShown[0], B, 'answered only once the list showed it first');
  assert.ok(up.reads >= 5, `the list was read again while it was old (${up.reads} reads)`);
  const down = qbit([A, B, C], { lag: 3 });
  const bottom = await move(down, { hash: B, where: 'bottom' });
  assert.deepEqual(bottom.body, { ok: true, seen: true });
  assert.equal(down.lastShown[2], B, 'answered only once the list showed it last');
  assert.ok(down.reads >= 5, `the list was read again while it was old (${down.reads} reads)`);
});

test('a read of the list that begins near the end of the three seconds is cut at their end, not three seconds later', async () => {
  // Reads 2 to 9 answer at once with the old places (about every 300 ms); the tenth, begun at about 2.7 s, never answers.
  const q = qbit([A, B, C], { lag: Infinity, read: (n) => (n >= 10 ? 'hang' : 'ok') });
  const { body, ms, lines } = await move(q, { hash: C, where: 'top' });
  assert.deepEqual(body, { ok: true, seen: false });
  assert.ok(ms < 4000, `answered in ${ms} ms: every read has only what is left of the three seconds`);
  assert.equal(lines.length, 1, 'one line says the move was not seen in time');
});

test('qBittorrent refusing the move answers as before, with no wait', async () => {
  const q = qbit([A, B, C], { refuse: true });
  const { res, ms } = await move(q, { hash: C, where: 'top' });
  // As before: Fastify answers with the engine's own status and its words (the page says its "could not move" sentence).
  assert.equal(res.statusCode, 409);
  assert.match(res.body, /Torrent queueing must be enabled/);
  assert.deepEqual(q.moves, [{ hash: [C], where: 'top' }]);
  assert.ok(ms < 250, `answered in ${ms} ms`);
});

test('a request with no usable hash is refused as before, and qBittorrent is neither read nor asked', async () => {
  const q = qbit([A, B, C]);
  const { res } = await move(q, { hash: 'not-a-hash', where: 'top' });
  assert.equal(res.statusCode, 400);
  assert.equal(q.reads, 0);
  assert.deepEqual(q.moves, []);
});

test('two moves at once: each is asked once, and each answers once the list shows its own move', async () => {
  const q = qbit([A, B, C, D], { lag: 2 });
  const s = await server(q);
  const [one, two] = await Promise.all([
    s.app.inject({ method: 'POST', url: '/api/queue/move', payload: { hash: D, where: 'top' } }),
    s.app.inject({ method: 'POST', url: '/api/queue/move', payload: { hash: A, where: 'bottom' } }),
  ]);
  await s.app.close();
  assert.deepEqual(one.json(), { ok: true, seen: true });
  assert.deepEqual(two.json(), { ok: true, seen: true });
  assert.deepEqual(q.moves.map((m) => m.where).sort(), ['bottom', 'top']);
  assert.equal(q.lastShown[0], D);
  assert.equal(q.lastShown[q.lastShown.length - 1], A);
});
