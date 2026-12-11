// Decides which fixture answers a request to /api. Pure: no server, no browser, no files, so it can be
// tested on its own (mocks.test.mjs) and the server only has to pass the request in and the answer out.
//
// A fixture set is a plain object. Its keys:
//   '/api/settings'                  a GET of that path, whatever its query
//   '/api/skipped?kind=tv'           a GET of exactly that path and query (wins over the one above)
//   'POST /api/queue/remove'         another method; the same two forms work with a method in front
// Its values:
//   any JSON value                   answered with 200
//   reply(status, body, headers)     a chosen status (an error, a header the page reads)
//   drop()                           the connection is cut, as when home cannot be reached
//   hang()                           no answer at all: the request stays on its way (a waiting line)
//   (req, ctx) => one of the above   decided per request; req.count says how many times it answered before

const REPLY = Symbol('reply');
const DROP = Symbol('drop');
const HANG = Symbol('hang');

export function reply(status, body, headers = {}) {
  return { [REPLY]: true, status, body, headers };
}

export function drop() {
  return { [DROP]: true };
}

export function hang() {
  return { [HANG]: true };
}

/** "POST /api/x?a=1" → { method, path, query } (the query without "?", '' when none). */
export function splitKey(key) {
  const m = /^([A-Z]+) (.*)$/.exec(key);
  const method = m ? m[1] : 'GET';
  const target = m ? m[2] : key;
  const q = target.indexOf('?');
  return { method, path: q < 0 ? target : target.slice(0, q), query: q < 0 ? '' : target.slice(q + 1) };
}

/** A key as stored: "GET /api/x" and "/api/x" are the same request, so they are one key ("/api/x"). */
export function normalKey(key) {
  return key.replace(/^GET /, '');
}

/** Later sets win key by key: the base first, then a state's overrides ("GET /x" replaces "/x" too). */
export function layer(...sets) {
  const out = {};
  for (const set of sets.filter(Boolean)) for (const [k, v] of Object.entries(set)) out[normalKey(k)] = v;
  return out;
}

/** Two query strings are the same when they have the same pairs, in any order. */
function sameQuery(a, b) {
  const sort = (s) => [...new URLSearchParams(s)].map(([k, v]) => `${k}=${v}`).sort().join('&');
  return sort(a) === sort(b);
}

/** The key of `fixtures` that answers this request, or null. An exact query wins over "any query". */
export function findKey(fixtures, method, path, query = '') {
  let anyQuery = null;
  for (const key of Object.keys(fixtures)) {
    const k = splitKey(key);
    if (k.method !== method || k.path !== path) continue;
    if (k.query === '') anyQuery ??= key;
    else if (sameQuery(k.query, query)) return key;
  }
  return anyQuery;
}

/**
 * The answering side for one shot: `answer(request)` gives what to send back, `missing` lists the calls
 * nothing answered (GETs get 404 no_mock, the rest a plain ok), `calls` every call, in order.
 * `request` is { method, path, query, body } with `body` already parsed when it was JSON.
 * `used(key)` tells whether a fixture answered at least once (a state's override that never did is suspect).
 */
export function createMocks(fixtures, ctx = {}) {
  const counts = new Map();
  const missing = [];
  const calls = [];

  const answer = (request) => {
    const method = (request.method ?? 'GET').toUpperCase();
    const query = request.query ?? '';
    const shown = `${method} ${request.path}${query ? `?${query}` : ''}`;
    calls.push(shown);
    const key = findKey(fixtures, method, request.path, query);
    if (key === null) {
      if (!missing.includes(shown)) missing.push(shown);
      return method === 'GET' ? { status: 404, body: { error: 'no_mock' }, headers: {} } : { status: 200, body: { ok: true }, headers: {} };
    }
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    let value = fixtures[key];
    if (typeof value === 'function') value = value({ ...request, method, query, count }, ctx);
    // An answer that comes later (a driving test's home that waits on something): the server waits for it.
    if (value && typeof value.then === 'function') return value.then(shape);
    return shape(value);
  };
  const shape = (value) => {
    if (value && value[DROP]) return { drop: true };
    if (value && value[HANG]) return { hang: true };
    if (value && value[REPLY]) return { status: value.status, body: value.body, headers: value.headers };
    return { status: 200, body: value === undefined ? null : value, headers: {} };
  };

  return { answer, missing, calls, used: (key) => (counts.get(key) ?? 0) > 0 };
}
