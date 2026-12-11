import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineSilent, SILENT_MS, SilentEngines, noAnswer } from '../src/engines/quick.ts';

/** An engine that takes the call and never answers, until the limit it was given passes (as `fetch` does). */
const never = (calls: { n: number }) => (limitMs: number) =>
  new Promise<string>((_, reject) => {
    calls.n++;
    setTimeout(() => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), limitMs);
  });

test('an engine that does not answer is given up after the limit, and the next page request inside twenty seconds does not call it at all', async () => {
  let now = 1_000_000;
  const calls = { n: 0 };
  const s = new SilentEngines(() => now, 40);
  const started = Date.now();
  await assert.rejects(s.quick('downloads', never(calls)), EngineSilent);
  assert.ok(Date.now() - started < 1000, 'given up at the limit');
  assert.equal(calls.n, 1);
  now += SILENT_MS - 1;
  const again = Date.now();
  await assert.rejects(s.quick('downloads', never(calls)), (e: unknown) => e instanceof EngineSilent && e.statusCode === 503 && e.message === 'engines_unavailable');
  assert.equal(calls.n, 1, 'not asked again');
  assert.ok(Date.now() - again < 20, 'answered at once');
  assert.deepEqual(s.said(), [{ engine: 'downloads', since: 1_000_000 }]);
  // Another engine is not held back by it.
  assert.equal(await s.quick('shows', async () => 'list'), 'list');
});

test('after twenty seconds one call is the probe; while it is out the others answer at once; an answer ends the silence', async () => {
  let now = 0;
  const calls = { n: 0 };
  const s = new SilentEngines(() => now, 40);
  await assert.rejects(s.quick('downloads', never(calls)));
  now += SILENT_MS + 1;
  let answer!: (v: string) => void;
  const probe = s.quick('downloads', () => (calls.n++, new Promise<string>((r) => (answer = r))));
  await new Promise((r) => setImmediate(r));
  await assert.rejects(s.quick('downloads', never(calls)), EngineSilent);
  assert.equal(calls.n, 2, 'only the probe went out');
  answer('back');
  assert.equal(await probe, 'back');
  assert.deepEqual(s.said(), []);
  assert.equal(await s.quick('downloads', async () => 'ok'), 'ok');
});

test('a probe that gets no answer keeps the engine silent for twenty seconds more, since the first time', async () => {
  let now = 500;
  const calls = { n: 0 };
  const s = new SilentEngines(() => now, 30);
  await assert.rejects(s.quick('films', never(calls)));
  now += SILENT_MS + 5;
  await assert.rejects(s.quick('films', never(calls)));
  assert.equal(calls.n, 2);
  await assert.rejects(s.quick('films', never(calls)));
  assert.equal(calls.n, 2);
  assert.deepEqual(s.said(), [{ engine: 'films', since: 500 }]);
});

test('an engine that answers with an error, or refuses the connection, is not remembered as silent', async () => {
  const s = new SilentEngines(() => 0, 30);
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  await assert.rejects(s.quick('shows', async () => Promise.reject(refused)), (e) => e === refused);
  await assert.rejects(s.quick('shows', async () => Promise.reject(new Error('HTTP 500'))), /HTTP 500/);
  assert.deepEqual(s.said(), []);
  assert.equal(noAnswer(refused), false);
  assert.equal(noAnswer(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })), true);
});

test('an answer that comes after the limit is handed over and ends the silence; a call that throws before asking leaves no probe out', async () => {
  let now = 0;
  const s = new SilentEngines(() => now, 20);
  const late: string[] = [];
  await assert.rejects(s.quick('films', () => new Promise<string>((r) => setTimeout(() => r('the list'), 400)), (v) => late.push(v)), EngineSilent);
  assert.equal(s.silent('films'), true);
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual(late, ['the list']);
  assert.equal(s.silent('films'), false);
  await assert.rejects(s.quick('search', never({ n: 0 })));
  now += SILENT_MS + 1;
  await assert.rejects(s.quick('search', () => { throw new Error('before asking'); }), /before asking/);
  assert.equal(await s.known('search', async () => 1), 1);
  assert.equal(await s.known('host', never({ n: 0 })), null);
});

const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('an older question that gives up after a newer one was answered does not mark the engine silent: it answers', async () => {
  const s = new SilentEngines(Date.now, 100);
  const calls = { n: 0 };
  // Sent first, while the engine was stuck: it gives up at its limit.
  const old = s.quick('downloads', never(calls)).catch((e) => e);
  await waitMs(40);
  assert.equal(await s.quick('downloads', async () => 'answer'), 'answer');
  assert.ok((await old) instanceof EngineSilent, 'the old question itself got no answer');
  assert.equal(s.silent('downloads'), false, 'the older failure wrote over the newer answer');
  let asked = 0;
  await s.quick('downloads', async () => ++asked);
  assert.equal(asked, 1, 'the next page asks it');
});

test('a probe that got no answer is followed, twenty seconds later, by another probe: the engine is never silent for ever', async () => {
  let now = 0;
  const calls = { n: 0 };
  const s = new SilentEngines(() => now, 30);
  await assert.rejects(s.quick('films', never(calls)));
  for (let probe = 2; probe <= 4; probe++) {
    now += SILENT_MS + 1;
    await assert.rejects(s.quick('films', never(calls)));
    assert.equal(calls.n, probe, `probe ${probe} went out`);
  }
  now += SILENT_MS + 1;
  assert.equal(await s.quick('films', async () => 'back'), 'back');
});

test('the request whose question is the probe is not refused its other questions; another request still is, at once', async () => {
  let now = 0;
  let silent = true;
  const asked: string[] = [];
  const s = new SilentEngines(() => now, 40);
  const engine = (what: string) => (ms: number) => (asked.push(what), silent ? never({ n: 0 })(ms) : Promise.resolve(what));
  await assert.rejects(s.quick('shows', engine('first')));
  silent = false;
  now += SILENT_MS + 1;
  asked.length = 0;
  const page = s.request();
  const other = s.request();
  let answer!: (v: string) => void;
  const probe = page.quick('shows', () => (asked.push('title'), new Promise<string>((r) => (answer = r))));
  await new Promise((r) => setImmediate(r));
  // Its own second and third questions go out while the probe is still out…
  assert.equal(await page.quick('shows', engine('episodes')), 'episodes');
  // …and with one of them answered the engine answers for everybody.
  assert.equal(await other.quick('shows', engine('another page')), 'another page');
  answer('the title');
  assert.equal(await probe, 'the title');
  assert.deepEqual(asked, ['title', 'episodes', 'another page']);
  // While a probe is out and nothing has answered yet, another request is refused at once.
  silent = true;
  await assert.rejects(s.quick('shows', engine('x')));
  now += SILENT_MS + 1;
  asked.length = 0;
  const p2 = s.request();
  const out = p2.quick('shows', () => new Promise<string>(() => {})).catch(() => null);
  await new Promise((r) => setImmediate(r));
  await assert.rejects(s.request().quick('shows', engine('refused')), EngineSilent);
  assert.deepEqual(asked, []);
  await out;
});

test('an answer that comes late to a callback that throws is not an unhandled rejection (that would stop Core)', async () => {
  const seen: unknown[] = [];
  const on = (e: unknown) => void seen.push(e);
  process.on('unhandledRejection', on);
  try {
    const s = new SilentEngines(Date.now, 30);
    await assert.rejects(s.quick('films', () => waitMs(250).then(() => 'late'), () => { throw new Error('late callback threw'); }));
    await waitMs(350);
    assert.deepEqual(seen, []);
    assert.equal(s.silent('films'), false);
  } finally {
    process.off('unhandledRejection', on);
  }
});

test('a call may be given a limit of its own (the whole list: eight seconds)', async () => {
  const s = new SilentEngines(Date.now, 30);
  let given = 0;
  assert.equal(await s.quick('films', (ms) => ((given = ms), waitMs(120).then(() => 'list')), { limitMs: 400 }), 'list');
  assert.equal(given, 400);
});
