import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Made-up secrets: one letter repeated.
const KEY = 'k'.repeat(32);
const TOKEN = `123456789:${'t'.repeat(35)}`;

let server: http.Server;
let base = '';
const seen: string[] = [];

before(async () => {
  // Answers every request as a service that refuses it.
  server = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"status_message":"refused"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.CINEHARBOR_TMDB_URL = `${base}/3`;
  process.env.CINEHARBOR_TELEGRAM_API = base;
});

after(() => server.close());

const failure = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error('the call did not fail');
};

test('a TMDB call that is refused says which call failed, never the key that was in its address', async () => {
  const { TmdbClient } = await import('../src/discovery/tmdb.ts');
  const err = await failure(new TmdbClient(KEY).configuration());
  assert.ok(seen.some((u) => u.includes(`api_key=${KEY}`)), 'the key did travel in the address');
  for (const text of [err.message, String(err)]) {
    assert.ok(!text.includes(KEY), `the key is in the error: ${text}`);
    assert.match(text, /HTTP 401 .*\/3\/configuration/);
  }
});

test('a Telegram call that is refused says which call failed, never the bot token that was in its address', async () => {
  const { TelegramBot } = await import('../src/notify/telegram.ts');
  const err = await failure(new TelegramBot(TOKEN).getMe());
  assert.ok(seen.some((u) => u.includes(TOKEN)), 'the token did travel in the address');
  for (const text of [err.message, String(err)]) {
    assert.ok(!text.includes(TOKEN) && !text.includes('t'.repeat(35)), `the token is in the error: ${text}`);
    assert.match(text, /HTTP 401 .*\/getMe/);
  }
});

test('an address with nothing secret in it is said whole, as before', async () => {
  const { http: call } = await import('../src/engines/http.ts');
  const err = await failure(call(`${base}/api/v3/movie/5?includeImages=false&term=heat`));
  assert.match(err.message, new RegExp(`^HTTP 401 ${base.replace(/\./g, '\\.')}/api/v3/movie/5\\?includeImages=false&term=heat: `));
});

test('every kind of key in an address is left out of the error: by its name in the query, whatever its case', async () => {
  const { http: call } = await import('../src/engines/http.ts');
  for (const name of ['api_key', 'apikey', 'apiKey', 'key', 'token', 'X-Plex-Token', 'passkey', 'torrent_pass', 'authkey', 'rsskey', 'password', 'secret']) {
    const err = await failure(call(`${base}/x?first=1&${name}=${KEY}&last=2`));
    assert.ok(!err.message.includes(KEY), `${name}: ${err.message}`);
    assert.ok(err.message.includes('first=1') && err.message.includes('last=2'), `${name}: the rest of the address stays: ${err.message}`);
  }
});

test('a Gemini key check that Google answers with "busy" says which call failed, never the key that was in its address', async () => {
  const { checkGeminiKey } = await import('../src/engines/gemini.ts');
  const real = globalThis.fetch;
  const asked: string[] = [];
  // Google's own address cannot be pointed elsewhere: the one call is answered here instead.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response('busy', { status: 503 });
  }) as typeof fetch;
  try {
    const err = await failure(checkGeminiKey(KEY));
    assert.ok(asked.some((u) => u.includes(`key=${KEY}`)), 'the key did travel in the address');
    for (const text of [err.message, String(err)]) {
      assert.ok(!text.includes(KEY), `the key is in the error: ${text}`);
      assert.match(text, /HTTP 503 .*\/v1beta\/models\?pageSize=1000&key=…/);
    }
  } finally {
    globalThis.fetch = real;
  }
});

test('a parameter whose name only ends in "key" or holds it is not taken for one', async () => {
  const { withoutSecrets } = await import('../src/engines/http.ts');
  assert.equal(withoutSecrets('http://h/x?ratingKey=12&monkey=3&keyword=heat'), 'http://h/x?ratingKey=12&monkey=3&keyword=heat');
});
