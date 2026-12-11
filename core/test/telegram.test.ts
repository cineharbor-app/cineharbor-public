import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/** Fake Telegram Bot API: records sent messages, serves queued updates. */
function fakeTelegram() {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const updates: unknown[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const method = req.url!.split('/').pop()!;
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader('content-type', 'application/json');
      if (method === 'getMe') return res.end(JSON.stringify({ ok: true, result: { id: 1, username: 'cineharbor_test_bot', first_name: 'CH' } }));
      if (method === 'getUpdates') return res.end(JSON.stringify({ ok: true, result: updates.splice(0) }));
      sent.push({ method, body });
      res.end(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
    });
  });
  return { server, sent, updates };
}

test('Telegram: validate token, link chat, notify imports (grouped), only answer the linked chat', async () => {
  const tg = fakeTelegram();
  await new Promise<void>((r) => tg.server.listen(0, r));
  process.env.CINEHARBOR_TELEGRAM_API = `http://127.0.0.1:${(tg.server.address() as { port: number }).port}`;
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const db = openDb(':memory:');
  const { app, notifier } = await buildServer(db, { logger: false });

  const tok = await app.inject({ method: 'POST', url: '/api/telegram/token', payload: { token: '123:abc' } });
  assert.equal(tok.json().bot, 'cineharbor_test_bot');

  // Not linked yet → nothing sent.
  assert.equal((await app.inject({ method: 'POST', url: '/api/telegram/link' })).json().linked, false);
  tg.updates.push({ update_id: 10, message: { chat: { id: 4242, first_name: 'Alex' }, text: 'hi' } });
  assert.equal((await app.inject({ method: 'POST', url: '/api/telegram/link' })).json().linked, true);
  assert.equal(tg.sent.at(-1)!.body.chat_id, 4242, 'welcome message to the linked chat');

  tg.sent.length = 0;
  await notifier.onImports([
    { kind: 'movie', folder: '/x', title: 'Dune', year: 2021, episode: null, quality: 'WEBDL-2160p', imdbId: null, tmdbId: 1, tvdbId: null, poster: 'http://img/p.jpg', libraryId: 1 },
    { kind: 'tv', folder: '/y', title: 'Severance', year: 2022, episode: 'S02E01 · Hello', quality: 'WEBDL-2160p', imdbId: null, tmdbId: null, tvdbId: 2, poster: null, libraryId: 2 },
    { kind: 'tv', folder: '/y', title: 'Severance', year: 2022, episode: 'S02E02 · Goodbye', quality: 'WEBDL-2160p', imdbId: null, tmdbId: null, tvdbId: 2, poster: null, libraryId: 2 },
  ]);
  assert.equal(tg.sent.length, 2, 'movie + one grouped message for two episodes');
  assert.equal(tg.sent[0].method, 'sendPhoto');
  assert.match(String(tg.sent[1].body.text), /S02E01[\s\S]*S02E02/);

  // Messages from another chat are ignored.
  tg.sent.length = 0;
  await notifier.handle({ update_id: 11, message: { chat: { id: 999 }, text: 'Dune' } });
  assert.equal(tg.sent.length, 0);

  // Turning off "downloaded" notifications.
  await app.inject({ method: 'PUT', url: '/api/telegram/prefs', payload: { downloaded: false } });
  await notifier.onImports([{ kind: 'movie', folder: '/x', title: 'X', year: 1, episode: null, quality: null, imdbId: null, tmdbId: 1, tvdbId: null, poster: null, libraryId: 1 }]);
  assert.equal(tg.sent.length, 0);

  await app.close();
  tg.server.close();
});
