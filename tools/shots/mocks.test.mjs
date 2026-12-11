import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMocks, drop, findKey, layer, normalKey, reply, splitKey } from './mocks.mjs';

const get = (m, path, query = '') => m.answer({ method: 'GET', path, query });

test('a key without a method is a GET, and a method in front of it is kept', () => {
  assert.deepEqual(splitKey('/api/settings'), { method: 'GET', path: '/api/settings', query: '' });
  assert.deepEqual(splitKey('POST /api/queue/remove'), { method: 'POST', path: '/api/queue/remove', query: '' });
  assert.deepEqual(splitKey('/api/skipped?kind=tv'), { method: 'GET', path: '/api/skipped', query: 'kind=tv' });
});

test('a plain value is answered with 200 as it is', () => {
  const m = createMocks({ '/api/version': { version: '1.0.0' } });
  assert.deepEqual(get(m, '/api/version'), { status: 200, body: { version: '1.0.0' }, headers: {} });
});

test('a path without a query answers that path whatever the query', () => {
  const m = createMocks({ '/api/library-disks/item': { disk: 'main' } });
  assert.deepEqual(get(m, '/api/library-disks/item', 'kind=movie&id=7').body, { disk: 'main' });
  assert.deepEqual(m.missing, []);
});

test('a path with its query wins over the same path with any query, in any order of the pairs', () => {
  const f = { '/api/skipped': ['any'], '/api/skipped?kind=tv&x=1': ['tv'] };
  assert.equal(findKey(f, 'GET', '/api/skipped', 'x=1&kind=tv'), '/api/skipped?kind=tv&x=1');
  assert.equal(findKey(f, 'GET', '/api/skipped', 'kind=movie'), '/api/skipped');
});

test('a key with a query does not answer the same path with another query', () => {
  const m = createMocks({ '/api/skipped?kind=tv': [] });
  assert.equal(get(m, '/api/skipped', 'kind=movie').status, 404);
});

test('a GET key does not answer a POST to the same path', () => {
  const m = createMocks({ '/api/downloads/paused': { paused: false } });
  assert.deepEqual(m.answer({ method: 'POST', path: '/api/downloads/paused', query: '' }).body, { ok: true });
  assert.deepEqual(m.missing, ['POST /api/downloads/paused']);
});

test('an unknown GET answers 404 no_mock and is listed once with its query', () => {
  const m = createMocks({});
  assert.deepEqual(get(m, '/api/nothing', 'a=1'), { status: 404, body: { error: 'no_mock' }, headers: {} });
  get(m, '/api/nothing', 'a=1');
  assert.deepEqual(m.missing, ['GET /api/nothing?a=1']);
  assert.equal(m.calls.length, 2);
});

test('an unknown POST, PUT or DELETE answers ok and is listed', () => {
  const m = createMocks({});
  for (const method of ['POST', 'PUT', 'DELETE']) assert.deepEqual(m.answer({ method, path: '/api/x', query: '' }), { status: 200, body: { ok: true }, headers: {} });
  assert.deepEqual(m.missing, ['POST /api/x', 'PUT /api/x', 'DELETE /api/x']);
});

test('reply() sets the status and headers the page reads', () => {
  const m = createMocks({ '/api/activity': reply(503, { error: 'engines_unavailable' }), '/api/organize/items': reply(200, [], { 'x-organize-gen': '4' }) });
  assert.deepEqual(get(m, '/api/activity'), { status: 503, body: { error: 'engines_unavailable' }, headers: {} });
  assert.equal(get(m, '/api/organize/items').headers['x-organize-gen'], '4');
});

test('drop() asks for the connection to be cut', () => {
  const m = createMocks({ '/api/settings': drop() });
  assert.deepEqual(get(m, '/api/settings'), { drop: true });
});

test('a function fixture sees the request, the context and how many times it answered before', () => {
  const seen = [];
  const m = createMocks(
    {
      'POST /api/cleanup/apply': (req, ctx) => {
        seen.push([req.body.items.length, req.count, ctx.lang]);
        return { results: [] };
      },
    },
    { lang: 'he' },
  );
  m.answer({ method: 'POST', path: '/api/cleanup/apply', query: '', body: { items: [1, 2] } });
  m.answer({ method: 'post', path: '/api/cleanup/apply', query: '', body: { items: [1] } });
  assert.deepEqual(seen, [[2, 0, 'he'], [1, 1, 'he']]);
});

test('the first load can fail and the next ones answer', () => {
  const m = createMocks({ '/api/settings': (req) => (req.count === 0 ? drop() : { language: 'he' }) });
  assert.deepEqual(get(m, '/api/settings'), { drop: true });
  assert.equal(get(m, '/api/settings').status, 200);
});

test('a later layer replaces a key of the base and keeps the others', () => {
  const f = layer({ '/api/a': 1, '/api/b': 2 }, { '/api/b': 3 }, undefined);
  assert.deepEqual(f, { '/api/a': 1, '/api/b': 3 });
});

test('a fixture answering null is an answer, not a missing mock', () => {
  const m = createMocks({ '/api/made-up/answer': null });
  assert.deepEqual(get(m, '/api/made-up/answer'), { status: 200, body: null, headers: {} });
  assert.deepEqual(m.missing, []);
});

test('a fixture that never answered is told apart from one that did', () => {
  const m = createMocks({ '/api/a': 1, '/api/b': 2 });
  get(m, '/api/a', 'x=1');
  assert.equal(m.used('/api/a'), true);
  assert.equal(m.used('/api/b'), false);
});

test('a path answers only itself, not a longer path that starts with it', () => {
  const m = createMocks({ '/api/library-disks': { disks: [] } });
  assert.equal(get(m, '/api/library-disks/item').status, 404);
  assert.deepEqual(m.missing, ['GET /api/library-disks/item']);
});

test('an override written "GET /api/x" replaces the base "/api/x", and counts as used when it answers', () => {
  const f = layer({ '/api/activity': { items: ['base'] } }, { 'GET /api/activity': { items: ['state'] } });
  assert.deepEqual(Object.keys(f), ['/api/activity']);
  const m = createMocks(f);
  assert.deepEqual(get(m, '/api/activity').body, { items: ['state'] });
  assert.equal(m.used(normalKey('GET /api/activity')), true);
});

test('a fixture can leave a request with no answer, as a request still on its way (a waiting line)', async () => {
  const { hang } = await import('./mocks.mjs');
  const m = createMocks({ 'POST /api/vpn/use': hang() });
  assert.deepEqual(m.answer({ method: 'POST', path: '/api/vpn/use' }), { hang: true });
});
