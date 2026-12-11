// One request stores the VPN choice with its keys (POST /api/vpn/use), and the VPN read tells the page all of it
// (GET /api/vpn/credentials). Home keeps the tag of the last write it took (`vpn.tag`) and whose key is stored
// (`vpn.keyFor`), both in the state store, in the same database as the settings and the keys.
// Every key and token here is made up (one letter repeated).
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-vpnuse-'));
process.env.CINEHARBOR_DATA_DIR = `${dir}/data`;

const PRIVATE = `${'A'.repeat(43)}=`;
const PRESHARED = `${'B'.repeat(43)}=`;
const OTHER_PRIVATE = `${'D'.repeat(43)}=`;
const NORD_KEY = `${'E'.repeat(43)}=`;
const TOKEN = 't'.repeat(64);
const SECRETS = [PRIVATE, PRESHARED, OTHER_PRIVATE, NORD_KEY, TOKEN, `${'F'.repeat(43)}=`];
const anyKey = (text: string) => SECRETS.some((k) => text.includes(k));

/** The page's tags (random in the page; fixed here). */
const T0 = 'tag-0000-aaaa';
const T1 = 'tag-1111-bbbb';
const T2 = 'tag-2222-cccc';
const T3 = 'tag-3333-dddd';

const MULLVAD = { provider: 'other', otherProvider: 'mullvad', serverCountries: 'Sweden' };
const MULLVAD_KEYS = { wireguardPrivateKey: OTHER_PRIVATE, wireguardAddresses: '10.64.0.2/32' };
const AIRVPN = { provider: 'other', otherProvider: 'airvpn', serverCountries: 'Netherlands' };
/** AirVPN's key with its address and its preshared key (the preshared key is true only of the private key it was
 * stored with: docs/STATE-MACHINES.md 13.3, 11.2 I6). */
const AIR_PAIR = { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32', wireguardPresharedKey: PRESHARED };
const OTHER_PRESHARED = `${'F'.repeat(43)}=`;
/** The stored fingerprint of the pair, read raw (a test may; nothing in Core reads it past its one function). */
const pairPrint = (state: { get: <T>(k: string) => T | null }) => state.get<unknown>('vpn.pskPair') ?? null;

const { StateStore } = await import('../src/discovery/candidates.ts');
const storedVpn = await import('../src/vpn/stored.ts');

/** The state store, with what was written to it, and a key whose write throws (a full disk, half way through). */
class SpyState extends StateStore {
  sets: string[] = [];
  failOn: string | null = null;
  set(key: string, value: unknown) {
    this.sets.push(key);
    if (key === this.failOn) throw new Error('disk I/O error');
    super.set(key, value);
  }
}

let n = 0;
interface World {
  vpn?: object;
  keys?: Record<string, string>;
  /** Whose key is stored, named by home for the key stored here (as /use names it). */
  keyFor?: string;
  /** The stored value of whose key exactly as given (a value written before whose key carried its key's fingerprint). */
  rawKeyFor?: unknown;
  tag?: string;
  holds?: string[];
  /** The engines' phase in this run of Core; 'unreadable': the status cannot be read; 'hangs': it never answers. */
  phase?: string;
  lines?: string[];
}

/** Core's routes on a real database in a temporary folder, as the server registers them, with a fake stack. */
async function home(w: World = {}) {
  const Fastify = (await import('fastify')).default;
  const { apiRoutes } = await import('../src/routes/api.ts');
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const db = openDb(path.join(dir, `home-${++n}.db`));
  const settings = new SettingsStore(db);
  const secrets = new SecretsStore(db);
  const state = new SpyState(db);
  if (w.vpn) settings.update({ vpn: w.vpn } as never);
  if (w.keys) secrets.set(w.keys);
  if (w.keyFor === 'unknown') storedVpn.unknownKeyFor(state);
  else if (w.keyFor) storedVpn.nameKeyFor(state, w.keyFor, w.keys?.wireguardPrivateKey ?? '');
  if (w.rawKeyFor !== undefined) state.set('vpn.keyFor', w.rawKeyFor);
  if (w.tag) state.set('vpn.tag', w.tag);
  state.sets = [];
  const started: string[] = [];
  const stack = {
    apply: () => void started.push('apply'),
    applying: () => false,
    holds: () => w.holds ?? [],
    status: async () => {
      if (w.phase === 'unreadable') throw new Error('docker not answering');
      // Docker that takes the call and never answers.
      if (w.phase === 'hangs') return new Promise<never>(() => {});
      return { phase: w.phase ?? 'ready' };
    },
  };
  const lines = w.lines;
  const app = Fastify(lines ? { logger: { level: 'trace', stream: { write: (l: string) => void lines.push(l) } } } : {});
  await app.register(apiRoutes, { settings, state });
  await app.register(stackRoutes, { stack: stack as never, secrets, settings, state, db });
  const use = (payload: object) => app.inject({ method: 'POST', url: '/api/vpn/use', payload });
  const read = async () => (await app.inject({ method: 'GET', url: '/api/vpn/credentials' })).json();
  /** The VPN's own stored values (a fresh keys store also holds four engine keys of its own). */
  const stored = () => {
    const s = secrets.get();
    return {
      vpn: settings.get().vpn,
      keys: { nordvpnToken: s.nordvpnToken, wireguardPrivateKey: s.wireguardPrivateKey, wireguardAddresses: s.wireguardAddresses, wireguardPresharedKey: s.wireguardPresharedKey },
      keyFor: storedVpn.whoseKey({ state, secrets }),
      tag: state.get('vpn.tag'),
    };
  };
  const close = async () => {
    await app.close();
    db.close();
  };
  return { app, db, settings, secrets, state, started, use, read, stored, close };
}

/** NordVPN's own server, faked: every call waits until the test answers it. Nothing leaves the test. */
function fakeNord() {
  const real = globalThis.fetch;
  const calls: { url: string; auth: string; answer: (r: Response) => void; fail: (e: unknown) => void }[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    new Promise<Response>((answer, fail) => {
      // As a real fetch does: the limit home gives the call ends it.
      init?.signal?.addEventListener('abort', () => fail(init.signal!.reason));
      calls.push({ url: String(url), auth: String((init?.headers as Record<string, string>)?.Authorization ?? ''), answer, fail });
    })) as typeof fetch;
  return {
    calls,
    key: (i = 0, key = NORD_KEY) => calls[i].answer(new Response(JSON.stringify({ nordlynx_private_key: key }), { status: 200 })),
    restore: () => {
      globalThis.fetch = real;
    },
  };
}
const until = async (what: () => boolean) => {
  for (let i = 0; i < 400 && !what(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(what(), 'waited too long');
};
/** NordVPN answers every call at once with `answer`. */
async function withNord<T>(answer: () => Promise<Response> | Response, body: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => answer()) as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}
const nordKey = () => new Response(JSON.stringify({ nordlynx_private_key: NORD_KEY }), { status: 200 });

test('NordVPN with a new token: the choice, the token and its key, whose key and the tag are stored together, and the engines start', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED }, keyFor: 'other:airvpn', tag: T0 });
  const res = await withNord(nordKey, () => h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn', serverCountries: 'Germany', serverCity: 'Berlin' }, nordvpnToken: ` ${TOKEN} ` }));
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), {
    ok: true,
    vpn: { provider: 'nordvpn', serverCountries: 'Germany', serverCity: 'Berlin' },
    hasKey: true,
    hasPresharedKey: false,
    hasNordToken: true,
    keyFor: 'nordvpn',
    tag: T1,
    held: [],
  });
  assert.deepEqual(h.stored(), {
    vpn: { provider: 'nordvpn', serverCountries: 'Germany', serverCity: 'Berlin' },
    keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY, wireguardAddresses: undefined, wireguardPresharedKey: undefined },
    keyFor: 'nordvpn',
    tag: T1,
  });
  assert.deepEqual(h.started, ['apply']);
  assert.deepEqual(await h.read(), { vpn: h.stored().vpn, hasKey: true, hasPresharedKey: false, hasNordToken: true, keyFor: 'nordvpn', tag: T1, held: [] }, 'the VPN read answers what /use answered, without ok');
  await h.close();
});

test('another provider with a private key, its address and its preshared key: stored together, the key checked and cleaned', async () => {
  const h = await home({ vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY }, keyFor: 'nordvpn', tag: T0 });
  const res = await h.use({ tag: T1, on: T0, vpn: AIRVPN, wireguardPrivateKey: `PrivateKey = ${PRIVATE}`, wireguardAddresses: ' 10.99.99.99/32 ', wireguardPresharedKey: ` "${PRESHARED}" ` });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().keyFor, 'other:airvpn');
  assert.equal(res.json().hasPresharedKey, true);
  const s = h.stored();
  assert.deepEqual(s.vpn, AIRVPN);
  assert.equal(s.keys.wireguardPrivateKey, PRIVATE);
  assert.equal(s.keys.wireguardPresharedKey, PRESHARED);
  assert.equal(s.keys.wireguardAddresses, '10.99.99.99/32');
  assert.equal(s.keyFor, 'other:airvpn');
  assert.equal(s.tag, T1);
  // A new private key without a preshared key and without an address clears both: they belonged to the old key.
  const again = await h.use({ tag: T2, on: T1, vpn: MULLVAD, wireguardPrivateKey: OTHER_PRIVATE });
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual(h.stored().keys, { nordvpnToken: TOKEN, wireguardPrivateKey: OTHER_PRIVATE, wireguardAddresses: undefined, wireguardPresharedKey: undefined });
  assert.equal(h.stored().keyFor, 'other:mullvad');
  await h.close();
});

test('the stored key is kept for the provider it belongs to: a new country, the same key, the engines started again', async () => {
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const res = await h.use({ tag: T1, on: T0, vpn: { provider: 'other', otherProvider: 'mullvad', serverCountries: 'Norway' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(h.stored(), {
    vpn: { provider: 'other', otherProvider: 'mullvad', serverCountries: 'Norway' },
    keys: { nordvpnToken: undefined, ...MULLVAD_KEYS, wireguardPresharedKey: undefined },
    keyFor: 'other:mullvad',
    tag: T1,
  });
  assert.deepEqual(h.started, ['apply']);
  await h.close();
});

test("keeping a key is refused when the stored key is another provider's, when no key is stored, and when whose it is is unknown", async () => {
  for (const [why, w, vpn] of [
    ["another provider's key", { vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE, wireguardPresharedKey: PRESHARED, wireguardAddresses: '10.99.99.99/32' }, keyFor: 'other:airvpn' }, MULLVAD],
    ['no key stored', { vpn: MULLVAD, keyFor: 'other:mullvad' }, MULLVAD],
    ['whose key is unknown', { vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'unknown' }, MULLVAD],
    ['nothing says whose key', { vpn: MULLVAD, keys: MULLVAD_KEYS }, MULLVAD],
    ["NordVPN's key for another provider", { vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY }, keyFor: 'nordvpn' }, MULLVAD],
    ["another provider's key for NordVPN", { vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad' }, { provider: 'nordvpn' }],
  ] as const) {
    const h = await home({ ...w, tag: T0 });
    const before = h.stored();
    const res = await h.use({ tag: T1, on: T0, vpn });
    assert.equal(res.statusCode, 409, why);
    assert.deepEqual(res.json(), { error: 'key_missing' }, why);
    assert.deepEqual(h.stored(), before, `${why}: nothing stored`);
    assert.deepEqual(h.started, [], `${why}: nothing started`);
    await h.close();
  }
});

test('"no VPN" leaves the keys and whose they are; back to the same provider, its key is kept', async () => {
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  // A key sent with "no VPN" is not read.
  const off = await h.use({ tag: T1, on: T0, vpn: { provider: 'none' }, wireguardPrivateKey: PRIVATE });
  assert.equal(off.statusCode, 200, off.body);
  assert.deepEqual(h.stored(), { vpn: { provider: 'none' }, keys: { nordvpnToken: undefined, ...MULLVAD_KEYS, wireguardPresharedKey: undefined }, keyFor: 'other:mullvad', tag: T1 });
  assert.equal(off.json().keyFor, 'other:mullvad');
  const back = await h.use({ tag: T2, on: T1, vpn: MULLVAD });
  assert.equal(back.statusCode, 200, back.body);
  assert.deepEqual(h.stored().vpn, MULLVAD);
  assert.equal(h.stored().keys.wireguardPrivateKey, OTHER_PRIVATE);
  assert.deepEqual(h.started, ['apply', 'apply']);
  await h.close();
});

test('the country picker puts its place into the stored choice: the provider stays, a new country drops the city', async () => {
  const h = await home({ vpn: { provider: 'nordvpn', serverCountries: 'Germany', serverCity: 'Berlin' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY }, keyFor: 'nordvpn', tag: T0 });
  const city = await h.use({ tag: T1, on: T0, place: { serverCountries: 'Germany', serverCity: 'Frankfurt' } });
  assert.equal(city.statusCode, 200, city.body);
  assert.deepEqual(h.stored().vpn, { provider: 'nordvpn', serverCountries: 'Germany', serverCity: 'Frankfurt' });
  // A new country: the city sent with it belonged to the old one.
  const country = await h.use({ tag: T2, on: T1, place: { serverCountries: 'Netherlands', serverCity: 'Frankfurt' } });
  assert.equal(country.statusCode, 200, country.body);
  assert.deepEqual(h.stored().vpn, { provider: 'nordvpn', serverCountries: 'Netherlands' });
  // "Any city" in the same country: the place has no city.
  await h.use({ tag: T3, on: T2, place: { serverCountries: 'Netherlands', serverCity: 'Amsterdam' } });
  await h.use({ tag: 'tag-4444-eeee', on: T3, place: { serverCountries: 'Netherlands' } });
  assert.deepEqual(h.stored().vpn, { provider: 'nordvpn', serverCountries: 'Netherlands' });
  assert.equal(h.stored().keys.wireguardPrivateKey, NORD_KEY, 'the key is kept');
  assert.equal(h.started.length, 4);
  // "Nearest": no city with it.
  await h.use({ tag: 'tag-5555-ffff', on: 'tag-4444-eeee', place: { serverCountries: 'auto', serverCity: 'Amsterdam' } });
  assert.deepEqual(h.stored().vpn, { provider: 'nordvpn', serverCountries: 'auto' });
  await h.close();
});

test('the picker is refused on a stale tag, with no VPN chosen, and without the provider\'s own key, and stores nothing', async () => {
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T1 });
  const stale = await h.use({ tag: T2, on: T0, place: { serverCountries: 'Norway' } });
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(stale.json(), { error: 'vpn_changed' });
  assert.deepEqual(h.stored().vpn, MULLVAD);
  await h.close();

  const none = await home({ vpn: { provider: 'none' }, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const off = await none.use({ tag: T1, on: T0, place: { serverCountries: 'Norway' } });
  assert.equal(off.statusCode, 400);
  assert.deepEqual(off.json(), { error: 'provider_required' });
  assert.deepEqual(none.stored().vpn, { provider: 'none' });
  await none.close();

  const other = await home({ vpn: MULLVAD, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  const missing = await other.use({ tag: T1, on: T0, place: { serverCountries: 'Norway' } });
  assert.equal(missing.statusCode, 409);
  assert.deepEqual(missing.json(), { error: 'key_missing' });
  assert.equal(other.stored().tag, T0);
  assert.deepEqual(other.started, []);
  await other.close();
});

test('the stored choice is built from the four known fields only: a city without a country or with "nearest" is dropped, text is limited', async () => {
  const h = await home();
  const first = await h.use({ tag: T1, on: null, vpn: { provider: 'other', otherProvider: ' mullvad ', serverCity: 'Malmo', port: 51820, extra: 'x' }, wireguardPrivateKey: OTHER_PRIVATE });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(h.stored().vpn, { provider: 'other', otherProvider: 'mullvad' });
  await h.use({ tag: T2, on: T1, vpn: { ...MULLVAD, serverCountries: 'auto', serverCity: 'Malmo' } });
  assert.deepEqual(h.stored().vpn, { provider: 'other', otherProvider: 'mullvad', serverCountries: 'auto' });
  for (const [vpn, error] of [
    [{ provider: 'expressvpn' }, 'provider_required'],
    [{ provider: 'other' }, 'provider_required'],
    [{ provider: 'other', otherProvider: '  ' }, 'provider_required'],
    [{ provider: 'other', otherProvider: 'x'.repeat(65) }, 'provider_required'],
    [{ provider: null }, 'provider_required'],
    [{ ...MULLVAD, serverCountries: 'x'.repeat(101) }, 'bad_request'],
    [{ ...MULLVAD, serverCity: 7 }, 'bad_request'],
  ] as const) {
    const res = await h.use({ tag: T3, on: T2, vpn });
    assert.equal(res.statusCode, 400, JSON.stringify(vpn));
    assert.deepEqual(res.json(), { error }, JSON.stringify(vpn));
  }
  assert.equal(h.stored().tag, T2);
  await h.close();
});

test('every refusal leaves the choice, the keys, whose key and the tag exactly as they were, and starts nothing', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED, nordvpnToken: TOKEN }, keyFor: 'other:airvpn', tag: T0 });
  const before = h.stored();
  const refusals: [object, number, string][] = [
    [{ tag: T1, on: 'tag-9999-zzzz', vpn: MULLVAD, wireguardPrivateKey: OTHER_PRIVATE }, 409, 'vpn_changed'],
    [{ tag: T1, on: null, vpn: MULLVAD, wireguardPrivateKey: OTHER_PRIVATE }, 409, 'vpn_changed'],
    [{ tag: T1, on: T0, vpn: { provider: 'other' }, wireguardPrivateKey: OTHER_PRIVATE }, 400, 'provider_required'],
    [{ tag: T1, on: T0, vpn: MULLVAD, wireguardAddresses: '10.64.0.2/32' }, 400, 'key_required'],
    [{ tag: T1, on: T0, vpn: MULLVAD, wireguardPresharedKey: PRESHARED }, 400, 'key_required'],
    [{ tag: T1, on: T0, vpn: MULLVAD, wireguardPrivateKey: `${'D'.repeat(40)}=` }, 400, 'private_key_invalid'],
    [{ tag: T1, on: T0, vpn: AIRVPN, wireguardPrivateKey: OTHER_PRIVATE, wireguardPresharedKey: 'not a key' }, 400, 'preshared_key_invalid'],
    [{ tag: T1, on: T0, vpn: MULLVAD }, 409, 'key_missing'],
    [{ tag: T1, on: T0, place: { serverCountries: 'Norway' }, vpn: MULLVAD }, 400, 'bad_request'],
    [{ tag: 'short', on: T0, vpn: AIRVPN }, 400, 'bad_request'],
    [{ on: T0, vpn: AIRVPN }, 400, 'bad_request'],
    [{ tag: T1, vpn: AIRVPN }, 400, 'bad_request'],
    [{ tag: T1, on: T0 }, 400, 'bad_request'],
    [{ tag: T1, on: T0, vpn: AIRVPN, apply: 'no' }, 400, 'bad_request'],
    [{ tag: T1, on: T0, vpn: AIRVPN, wireguardPrivateKey: 42 }, 400, 'bad_request'],
  ];
  for (const [payload, code, error] of refusals) {
    const res = await h.use(payload);
    assert.equal(res.statusCode, code, `${error}: ${res.body}`);
    assert.deepEqual(res.json(), { error }, JSON.stringify(payload).replaceAll(OTHER_PRIVATE, 'KEY'));
    assert.deepEqual(h.stored(), before, `${error}: nothing stored`);
  }
  for (const [answer, error] of [
    [() => new Response('{"errors":{"message":"Unauthorized"}}', { status: 401 }), 'nordvpn_token_invalid'],
    [() => new Response('{}', { status: 403 }), 'nordvpn_token_invalid'],
    [() => new Response('{}', { status: 200 }), 'nordvpn_token_invalid'],
    [() => new Response('bad gateway', { status: 502 }), 'nordvpn_unreachable'],
    [() => Promise.reject(new TypeError('fetch failed')), 'nordvpn_unreachable'],
    [() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'nordvpn_unreachable'],
  ] as const) {
    const res = await withNord(answer, () => h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }));
    assert.equal(res.statusCode, error === 'nordvpn_unreachable' ? 503 : 400, `${error}: ${res.body}`);
    assert.deepEqual(res.json(), { error });
    assert.deepEqual(h.stored(), before, `${error}: nothing stored`);
  }
  assert.deepEqual(h.started, []);
  assert.deepEqual(h.state.sets, [], 'not one write to the state store');
  await h.close();
});

test('a write that throws half way leaves the choice, the keys, whose key and the tag as they were', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED }, keyFor: 'other:airvpn', tag: T0 });
  const before = h.stored();
  // The tag is the last value written: the choice, the keys and whose key were written before it.
  h.state.failOn = 'vpn.tag';
  const res = await h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS });
  assert.equal(res.statusCode, 500);
  assert.ok(h.state.sets.includes('vpn.keyFor') && h.state.sets.includes('vpn.tag'), 'whose key was written before the write that threw');
  h.state.failOn = null;
  assert.deepEqual(h.stored(), before);
  assert.deepEqual(h.started, []);
  // The database is usable again (no transaction left open).
  const ok = await h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS });
  assert.equal(ok.statusCode, 200, ok.body);
  await h.close();
});

test('the same request twice, one after the other: both answered ok, stored once, and only the first is logged as stored', async () => {
  const lines: string[] = [];
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0, lines });
  const body = { tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS };
  const first = await h.use(body);
  const second = await h.use(body);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(second.json(), first.json());
  assert.equal(h.state.sets.filter((k) => k === 'vpn.tag').length, 1, 'stored once');
  // A start asked for twice is harmless.
  assert.deepEqual(h.started, ['apply', 'apply']);
  assert.equal(lines.filter((l) => /VPN choice stored/.test(l)).length, 1);
  await h.close();
});

test('the same NordVPN request twice, both waiting for NordVPN at once: both answered ok, stored once', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  const nord = fakeNord();
  try {
    const body = { tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN };
    const a = h.use(body);
    const b = h.use(body);
    await until(() => nord.calls.length === 2);
    nord.key(0);
    nord.key(1);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.statusCode, 200, ra.body);
    assert.equal(rb.statusCode, 200, rb.body);
    assert.deepEqual(ra.json(), rb.json());
    assert.equal(h.state.sets.filter((k) => k === 'vpn.tag').length, 1, 'stored once');
    assert.equal(h.stored().keyFor, 'nordvpn');
  } finally {
    nord.restore();
  }
  await h.close();
});

test('a request made on an old tag is refused: a newer choice is never undone', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  assert.equal((await h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS })).statusCode, 200);
  const old = await h.use({ tag: T2, on: T0, vpn: { provider: 'none' } });
  assert.equal(old.statusCode, 409);
  assert.deepEqual(old.json(), { error: 'vpn_changed' });
  assert.deepEqual(h.stored().vpn, MULLVAD);
  assert.equal(h.stored().tag, T1);
  // The first request on an install that never stored a tag is made on none.
  const fresh = await home();
  assert.equal((await fresh.use({ tag: T1, on: null, vpn: { provider: 'none' } })).statusCode, 200);
  assert.equal((await fresh.use({ tag: T2, on: null, vpn: { provider: 'none' } })).statusCode, 409, 'none is old once a tag is stored');
  await fresh.close();
  await h.close();
});

test("a NordVPN request that waits while another request is stored is refused, and the other's pair stays whole", async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  const nord = fakeNord();
  try {
    const slow = h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN });
    await until(() => nord.calls.length === 1);
    const other = await h.use({ tag: T2, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS });
    assert.equal(other.statusCode, 200, other.body);
    nord.key(0);
    const res = await slow;
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: 'vpn_changed' });
  } finally {
    nord.restore();
  }
  assert.deepEqual(h.stored(), { vpn: MULLVAD, keys: { nordvpnToken: undefined, ...MULLVAD_KEYS, wireguardPresharedKey: undefined }, keyFor: 'other:mullvad', tag: T2 });
  assert.deepEqual(h.started, ['apply']);
  await h.close();
});

test("NordVPN's call failing while another copy of the same request stored it is answered ok, not as a refused token", async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  const nord = fakeNord();
  try {
    const body = { tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN };
    const a = h.use(body);
    const b = h.use(body);
    await until(() => nord.calls.length === 2);
    nord.key(0);
    const ra = await a;
    assert.equal(ra.statusCode, 200, ra.body);
    nord.calls[1].answer(new Response('{}', { status: 401 }));
    const rb = await b;
    assert.equal(rb.statusCode, 200, rb.body);
    assert.deepEqual(rb.json(), ra.json());
  } finally {
    nord.restore();
  }
  assert.equal(h.stored().keyFor, 'nordvpn');
  await h.close();
});

test('NordVPN not answering is said as not answering, never as a refused token', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  for (const answer of [() => new Response('', { status: 500 }), () => new Response('', { status: 503 }), () => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))]) {
    const res = await withNord(answer, () => h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json(), { error: 'nordvpn_unreachable' });
  }
  await h.close();
});

test("an answer that is not NordVPN's own (a challenge page, a portal) is said as not answering; NordVPN's own refusal stays a refused token", async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 });
  const before = h.stored();
  for (const [why, answer, error] of [
    ['a 403 challenge page', () => new Response('<html>Just a moment...</html>', { status: 403, headers: { 'content-type': 'text/html' } }), 'nordvpn_unreachable'],
    ['a 403 with no body', () => new Response('', { status: 403 }), 'nordvpn_unreachable'],
    ['a 200 portal page', () => new Response('<html>portal</html>', { status: 200 }), 'nordvpn_unreachable'],
    ['a 200 with no body', () => new Response('', { status: 200 }), 'nordvpn_unreachable'],
    ['a 200 that is a JSON list', () => new Response('[]', { status: 200 }), 'nordvpn_unreachable'],
    ['NordVPN\'s 401', () => new Response('', { status: 401 }), 'nordvpn_token_invalid'],
    ['NordVPN\'s 403 with its JSON', () => new Response('{"errors":{"code":101301,"message":"Forbidden"}}', { status: 403 }), 'nordvpn_token_invalid'],
    ['NordVPN\'s JSON without a key', () => new Response('{"id":1,"username":"x"}', { status: 200 }), 'nordvpn_token_invalid'],
  ] as const) {
    const res = await withNord(answer, () => h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }));
    assert.equal(res.statusCode, error === 'nordvpn_unreachable' ? 503 : 400, `${why}: ${res.body}`);
    assert.deepEqual(res.json(), { error }, why);
    assert.deepEqual(h.stored(), before, `${why}: nothing stored`);
  }
  await h.close();
});

test('home asks NordVPN for at most 15 seconds, well under the page\'s 30', { timeout: 40_000 }, async () => {
  const { NORDVPN_KEY_LIMIT_MS } = await import('../src/vpn/nordvpn.ts');
  assert.equal(NORDVPN_KEY_LIMIT_MS, 15_000);
  const late = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const never = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const nord = fakeNord();
  // The limit's own timer does not keep the test's process alive (a real call's socket would).
  const alive = setInterval(() => {}, 500);
  try {
    const t0 = Date.now();
    const a = late.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN });
    const b = never.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN });
    await until(() => nord.calls.length === 2);
    setTimeout(() => nord.key(0), 14_000);
    const [ra, rb] = await Promise.all([a, b]);
    const took = Date.now() - t0;
    assert.equal(ra.statusCode, 200, `an answer after 14 seconds is in time: ${ra.body}`);
    assert.equal(late.stored().keyFor, 'nordvpn');
    assert.equal(rb.statusCode, 503, rb.body);
    assert.deepEqual(rb.json(), { error: 'nordvpn_unreachable' });
    assert.ok(took >= 14_900 && took < 18_000, `NordVPN not answering is given up at 15 seconds: ${took} ms`);
    assert.equal(never.stored().tag, T0, 'nothing stored');
  } finally {
    clearInterval(alive);
    nord.restore();
  }
  await late.close();
  await never.close();
});

test('the wizard\'s save answers within seconds when the engines\' state cannot be read, and starts nothing', { timeout: 30_000 }, async () => {
  const h = await home({ phase: 'hangs' });
  const t0 = Date.now();
  const res = await Promise.race([
    h.use({ tag: T1, on: null, vpn: MULLVAD, ...MULLVAD_KEYS, apply: false }),
    new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
  ]);
  assert.ok(res, 'answered (the phase read has a limit of its own)');
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(Date.now() - t0 < 8_000, 'within the 5 seconds of the phase read');
  assert.deepEqual(h.started, [], 'what cannot be read starts nothing');
  assert.deepEqual(h.stored().vpn, MULLVAD, 'stored all the same');
  await h.close();
});

test('the wizard stores without starting the engines that are not started in this run, and starts the ones that are', async () => {
  const idle = await home({ phase: 'idle' });
  const first = await idle.use({ tag: T1, on: null, vpn: MULLVAD, ...MULLVAD_KEYS, apply: false });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(idle.stored().vpn, MULLVAD);
  assert.deepEqual(idle.started, [], 'a first install: the engines step starts everything');
  await idle.close();

  const running = await home({ phase: 'ready' });
  assert.equal((await running.use({ tag: T1, on: null, vpn: MULLVAD, ...MULLVAD_KEYS, apply: false })).statusCode, 200);
  assert.deepEqual(running.started, ['apply'], 'the wizard run again on an install whose engines are started');
  await running.close();

  const failed = await home({ phase: 'error' });
  await failed.use({ tag: T1, on: null, vpn: MULLVAD, ...MULLVAD_KEYS, apply: false });
  assert.deepEqual(failed.started, ['apply']);
  await failed.close();

  const unknown = await home({ phase: 'unreadable' });
  const res = await unknown.use({ tag: T1, on: null, vpn: MULLVAD, ...MULLVAD_KEYS, apply: false });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(unknown.started, [], 'when the phase cannot be read, nothing is started');
  assert.deepEqual(unknown.stored().vpn, MULLVAD);
  await unknown.close();
});

test('the wizard storing while a start from idle is under way gets a start of its own, with the choice it stored', async () => {
  // A start that begins from idle (Core's start with Docker ready; the engines step of a first install) keeps the
  // phase idle until the images are pulled, and reads the VPN's settings before that.
  const { StackManager } = await import('../src/stack/manager.ts');
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const m = new StackManager(h.settings, h.secrets);
  const runs: string[] = [];
  let finish!: () => void;
  const mm = m as unknown as { doApply: () => Promise<void>; syncForwardedPort: () => Promise<void>; phase: string };
  mm.doApply = async () => {
    runs.push(String(h.settings.get().vpn.serverCountries));
    await new Promise<void>((r) => (finish = r));
  };
  mm.syncForwardedPort = async () => {};
  m.apply();
  assert.equal(m.applying(), true);
  assert.equal(mm.phase, 'idle');
  const Fastify = (await import('fastify')).default;
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const app = Fastify();
  const stack = { apply: () => m.apply(), applying: () => m.applying(), holds: () => m.holds(), status: async () => ({ phase: mm.phase }) };
  await app.register(stackRoutes, { stack: stack as never, secrets: h.secrets, settings: h.settings, state: h.state, db: h.db });
  const r = await app.inject({ method: 'POST', url: '/api/vpn/use', payload: { tag: T1, on: T0, vpn: { ...MULLVAD, serverCountries: 'Norway' }, apply: false } });
  assert.equal(r.statusCode, 200, r.body);
  finish();
  for (let i = 0; i < 100 && runs.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
  finish();
  assert.deepEqual(runs, ['Sweden', 'Norway'], 'the start under way used the choice before; one more start uses the stored one');
  await app.close();
  await h.close();

  // Idle and no start under way (a first install): nothing is started, as before.
  const idle = await home({ phase: 'idle' });
  assert.equal((await idle.use({ tag: T1, on: null, vpn: MULLVAD, ...MULLVAD_KEYS, apply: false })).statusCode, 200);
  assert.deepEqual(idle.started, []);
  await idle.close();
});

test('the wizard storing while a start is under way and the engines\' state cannot be read gets a start of its own, with the choice it stored', { timeout: 30_000 }, async () => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const m = new StackManager(h.settings, h.secrets);
  const runs: string[] = [];
  const waits: (() => void)[] = [];
  const mm = m as unknown as { doApply: () => Promise<void>; syncForwardedPort: () => Promise<void> };
  mm.doApply = async () => {
    runs.push(String(h.settings.get().vpn.serverCountries));
    await new Promise<void>((r) => waits.push(r));
  };
  mm.syncForwardedPort = async () => {};
  m.apply();
  const Fastify = (await import('fastify')).default;
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const app = Fastify();
  // Docker busy with that start: its state (docker info, compose ps) does not come within the route's 5 seconds.
  const stack = { apply: () => m.apply(), applying: () => m.applying(), holds: () => m.holds(), status: () => new Promise(() => {}) };
  await app.register(stackRoutes, { stack: stack as never, secrets: h.secrets, settings: h.settings, state: h.state, db: h.db });
  // The route's own timer does not keep the test's process alive.
  const alive = setInterval(() => {}, 500);
  try {
    const r = await app.inject({ method: 'POST', url: '/api/vpn/use', payload: { tag: T1, on: T0, vpn: { ...MULLVAD, serverCountries: 'Norway' }, apply: false } });
    assert.equal(r.statusCode, 200, r.body);
  } finally {
    clearInterval(alive);
  }
  for (let i = 0; i < 100 && (m.applying() || waits.length); i++) {
    waits.splice(0).forEach((f) => f());
    await new Promise((res) => setTimeout(res, 10));
  }
  assert.deepEqual(runs, ['Sweden', 'Norway'], 'the start under way used the choice before; one more start uses the stored one');
  await app.close();
  await h.close();
});

test('held engines are named in the answer, and the choice is stored all the same', async () => {
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0, holds: ['stop_everything'] });
  const res = await h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().held, ['stop_everything']);
  assert.deepEqual(h.stored().vpn, MULLVAD);
  assert.deepEqual((await h.read()).held, ['stop_everything']);
  await h.close();
});

test('whose key is stored, on an install from before, is written once at the start from what is stored', async () => {
  const { settleKeyFor } = await import('../src/vpn/stored.ts');
  const cases: [string, World, string | null][] = [
    ['NordVPN with no address', { vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY } }, 'nordvpn'],
    ['another provider with its name and an address', { vpn: MULLVAD, keys: MULLVAD_KEYS }, 'other:mullvad'],
    ['NordVPN with an address (values that do not agree)', { vpn: { provider: 'nordvpn' }, keys: MULLVAD_KEYS }, 'unknown'],
    ['another provider with no address', { vpn: MULLVAD, keys: { wireguardPrivateKey: OTHER_PRIVATE } }, 'unknown'],
    ['another provider with no name', { vpn: { provider: 'other' }, keys: MULLVAD_KEYS }, 'unknown'],
    ['no VPN', { vpn: { provider: 'none' }, keys: MULLVAD_KEYS }, 'unknown'],
    ['nothing chosen', { keys: MULLVAD_KEYS }, 'unknown'],
    ['no key stored', { vpn: MULLVAD }, null],
    ['already written', { vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:airvpn' }, 'other:airvpn'],
  ];
  for (const [why, w, want] of cases) {
    const h = await home(w);
    settleKeyFor({ settings: h.settings, secrets: h.secrets, state: h.state });
    assert.equal(storedVpn.whoseKey(h), want, why);
    assert.equal((await h.read()).keyFor, want, why);
    // Once: a later start does not write it again from a choice that moved on.
    h.settings.update({ vpn: { provider: 'other', otherProvider: 'windscribe' } } as never);
    settleKeyFor({ settings: h.settings, secrets: h.secrets, state: h.state });
    assert.equal(storedVpn.whoseKey(h), want, `${why}, a second start`);
    await h.close();
  }
});

test("Core's start writes whose key is stored on an install from before, before any request of the VPN form is answered", async () => {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { buildServer } = await import('../src/server.ts');
  // An install from before: Mullvad and its key with an address, and nothing that says whose the key is.
  const db = openDb(path.join(dir, `home-${++n}.db`));
  new SettingsStore(db).update({ vpn: MULLVAD } as never);
  new SecretsStore(db).set(MULLVAD_KEYS);
  const state = new StateStore(db);
  assert.equal(state.get('vpn.keyFor') ?? null, null);
  const { app } = await buildServer(db, { logger: false });
  try {
    // Nothing has listened or been asked yet: the server as Core's start builds it, before app.listen.
    assert.equal(storedVpn.whoseKey({ state, secrets: new SecretsStore(db) }), 'other:mullvad');
    const read = (await app.inject({ method: 'GET', url: '/api/vpn/credentials' })).json();
    assert.equal(read.keyFor, 'other:mullvad', 'the first read already finds it');
  } finally {
    await app.close();
    db.close();
  }
});

/** What every reader of whose key says: the VPN read, keep, the country picker and State now (as the report has it). */
async function whoseEverywhere(h: Awaited<ReturnType<typeof home>>, tag: string) {
  const { readStateNow, formatStateNow } = await import('../src/system/statenow.ts');
  const read = await h.read();
  const keep = await h.use({ tag: T3, on: tag, vpn: h.settings.get().vpn });
  const place = await h.use({ tag: T3, on: tag, place: { serverCountries: 'Finland' } });
  const lines = await readStateNow({
    state: h.state,
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }) },
    updater: { status: () => ({ state: 'idle' }) },
    organizer: { status: () => ({ phase: 'idle' }) },
    settings: h.settings,
    secrets: h.secrets,
  });
  const vpn = lines.find((l) => l.machine === 'VPN')!;
  return { read: read.keyFor, keep: keep.statusCode, keepSays: keep.body, place: place.statusCode, stateNow: vpn.detail, broken: vpn.broken, report: formatStateNow(lines) };
}

test('whose key is true of the key stored now: a key written under a named owner by a write to the keys alone reads as unknown in keep, the picker, the VPN read and State now', async () => {
  // A writer that knows nothing of whose key: the released version after a rollback, a restore of the keys alone.
  const cases: [string, World, object, Record<string, string>][] = [
    ['Mullvad named with its key, then another key written', { vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0 }, { vpn: MULLVAD, ...MULLVAD_KEYS }, { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' }],
    ['NordVPN named with the key of its token, then another token and key written', { vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 }, { vpn: { provider: 'nordvpn', serverCountries: 'Germany' }, nordvpnToken: TOKEN }, { nordvpnToken: 'u'.repeat(64), wireguardPrivateKey: OTHER_PRIVATE }],
  ];
  for (const [why, w, body, under] of cases) {
    const h = await home(w);
    const named = await withNord(nordKey, () => h.use({ tag: T1, on: T0, ...body }));
    assert.equal(named.statusCode, 200, `${why}: ${named.body}`);
    const owner = named.json().keyFor as string;
    assert.notEqual(owner, 'unknown', why);
    h.secrets.set(under);
    const says = await whoseEverywhere(h, T1);
    assert.equal(says.read, 'unknown', `${why}: the VPN read`);
    assert.equal(says.keep, 409, `${why}: keep`);
    assert.deepEqual(JSON.parse(says.keepSays), { error: 'key_missing' }, why);
    assert.equal(says.place, 409, `${why}: the picker`);
    assert.equal(says.stateNow, 'a key is stored, whose is not known', `${why}: State now`);
    assert.deepEqual(says.broken, [], `${why}: said, not marked`);
    assert.equal(h.stored().tag, T1, `${why}: nothing stored`);
    // Typed once in the form, it is named again, for the key typed.
    const typed = await withNord(nordKey, () => h.use({ tag: T2, on: T1, ...body }));
    assert.equal(typed.statusCode, 200, typed.body);
    assert.equal(typed.json().keyFor, owner, why);
    await h.close();
  }
});

test('an update rolled back: a key the released version saved under whose key this version wrote reads as unknown when this version is back, and keep is refused', async () => {
  // The home checker's scenario (round fourteen), on Core's real start and a real database file.
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { buildServer } = await import('../src/server.ts');
  const file = path.join(dir, `rollback-${++n}.db`);
  // An install from before: Mullvad with its key.
  let db = openDb(file);
  new SettingsStore(db).update({ vpn: MULLVAD } as never);
  new SecretsStore(db).set(MULLVAD_KEYS);
  // 1. This version's first start names Mullvad (the launcher rolls back after three failed starts within 90 s:
  //    docs/STATE-MACHINES.md 11.2; buildServer has written whose key long before).
  let built = await buildServer(db, { logger: false });
  assert.equal(storedVpn.whoseKey({ state: new StateStore(db), secrets: new SecretsStore(db) }), 'other:mullvad');
  await built.app.close();
  db.close();
  // 2. Rolled back: the released page picks AirVPN (a PATCH, no tag) and saves AirVPN's key through the released key
  //    route, which writes the keys alone, neither whose key nor a tag.
  db = openDb(file);
  new SettingsStore(db).update({ vpn: AIRVPN } as never);
  new SecretsStore(db).set({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' });
  db.close();
  // 3. This version (or a later one) installs again: the inference does not rewrite a value.
  db = openDb(file);
  built = await buildServer(db, { logger: false });
  const app = built.app;
  try {
    const read = (await app.inject({ method: 'GET', url: '/api/vpn/credentials' })).json();
    assert.equal(read.keyFor, 'unknown', 'the VPN read');
    const now = (await app.inject({ method: 'GET', url: '/api/state' })).json() as { lines: { machine: string; detail?: string; broken?: string[] }[] };
    const line = now.lines.find((l) => l.machine === 'VPN')!;
    assert.equal(line.detail, 'a key is stored, whose is not known', 'State now');
    assert.deepEqual(line.broken, [], 'no false alarm about whose key it is');
    // 4. The new page: Mullvad again, keep (no key typed). Home must not start Mullvad with AirVPN's key.
    for (const vpn of [MULLVAD, AIRVPN]) {
      const keep = await app.inject({ method: 'POST', url: '/api/vpn/use', payload: { tag: 'tag-rollback-01', on: read.tag, vpn } });
      assert.equal(keep.statusCode, 409, `keep ${vpn.otherProvider}: ${keep.body}`);
      assert.deepEqual(keep.json(), { error: 'key_missing' });
    }
    const place = await app.inject({ method: 'POST', url: '/api/vpn/use', payload: { tag: 'tag-rollback-01', on: read.tag, place: { serverCountries: 'Finland' } } });
    assert.equal(place.statusCode, 409, 'the picker');
    assert.equal(new SecretsStore(db).get().wireguardPrivateKey, PRIVATE);
    assert.deepEqual(new SettingsStore(db).get().vpn, AIRVPN);
  } finally {
    await app.close();
    db.close();
  }
});

test("the inference at Core's start names the key it found: the same key keeps its owner, another key written later reads as unknown", async () => {
  for (const [why, w, owner] of [
    ['NordVPN', { vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY } }, 'nordvpn'],
    ['Mullvad', { vpn: MULLVAD, keys: MULLVAD_KEYS }, 'other:mullvad'],
  ] as const) {
    const h = await home({ ...w, tag: T0 });
    storedVpn.settleKeyFor(h);
    assert.equal((await h.read()).keyFor, owner, why);
    // What is stored speaks of the key by a short fingerprint, never by the key.
    const raw = JSON.stringify(h.state.get('vpn.keyFor'));
    assert.match(raw, /"[0-9a-f]{12}"/, `${why}: a fingerprint of 12 hex characters`);
    assert.ok(!anyKey(raw), `${why}: not the key`);
    h.secrets.set({ wireguardPrivateKey: PRIVATE });
    assert.equal((await h.read()).keyFor, 'unknown', `${why}: another key`);
    assert.equal((await h.use({ tag: T1, on: T0, vpn: h.settings.get().vpn })).statusCode, 409, `${why}: keep`);
    // A later start does not name it again (the inference never rewrites a value).
    storedVpn.settleKeyFor(h);
    assert.equal((await h.read()).keyFor, 'unknown', `${why}: a second start`);
    await h.close();
  }
});

test('whose key follows the key, not the place: a place, then keep, are both taken; a stored owner without a fingerprint reads as unknown', async () => {
  const h = await home({ vpn: MULLVAD, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:mullvad', tag: T0 });
  assert.equal((await h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS })).statusCode, 200);
  assert.equal((await h.use({ tag: T2, on: T1, place: { serverCountries: 'Norway' } })).statusCode, 200, 'a place');
  const keep = await h.use({ tag: T3, on: T2, vpn: { ...MULLVAD, serverCountries: 'Finland' } });
  assert.equal(keep.statusCode, 200, `keep after a place: ${keep.body}`);
  assert.equal(keep.json().keyFor, 'other:mullvad');
  await h.close();
  // A value as this branch wrote it before round fifteen (no fingerprint): no install has one; it reads as unknown.
  for (const rawKeyFor of ['other:mullvad', { owner: 'other:mullvad' }, { owner: 'other:mullvad', print: 'not-a-print' }]) {
    const old = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, rawKeyFor, tag: T0 });
    assert.equal((await old.read()).keyFor, 'unknown', JSON.stringify(rawKeyFor));
    assert.equal((await old.use({ tag: T1, on: T0, vpn: MULLVAD })).statusCode, 409, JSON.stringify(rawKeyFor));
    await old.close();
  }
});

test("the key's fingerprint and the pair's never leave home: not in an answer, a refusal, a log line or State now", async () => {
  const lines: string[] = [];
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE }, keyFor: 'other:airvpn', tag: T0, lines });
  const out: string[] = [];
  const prints = new Set<string>();
  const step = async (r: Promise<{ body: string }>) => {
    out.push((await r).body);
    const print = (JSON.stringify(h.state.get('vpn.keyFor')).match(/"([0-9a-f]{12})"/) ?? [])[1];
    if (print) prints.add(print);
    // The fingerprint of the private key with its preshared key, too.
    const pair = h.state.get<unknown>('vpn.pskPair');
    if (typeof pair === 'string') pairs.add(pair);
  };
  const pairs = new Set<string>();
  await step(h.use({ tag: 'tag-air-pair-01', on: T0, vpn: AIRVPN, ...AIR_PAIR }));
  await step(h.use({ tag: 'tag-air-pair-01', on: T0, vpn: AIRVPN, ...AIR_PAIR }));
  await step(h.use({ tag: 'tag-air-pair-02', on: 'tag-air-pair-01', vpn: AIRVPN, ...AIR_PAIR, wireguardPresharedKey: OTHER_PRESHARED }));
  await step(h.use({ tag: T1, on: 'tag-air-pair-02', vpn: MULLVAD, ...MULLVAD_KEYS }));
  await step(h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS }));
  await step(h.use({ tag: T2, on: T1, place: { serverCountries: 'Norway' } }));
  await step(h.use({ tag: T3, on: T2, vpn: MULLVAD }));
  await step(h.use({ tag: T3, on: T0, vpn: MULLVAD }));
  await step(h.use({ tag: 'tag-4444-eeee', on: T3, vpn: AIRVPN }));
  await step(withNord(nordKey, () => h.use({ tag: 'tag-5555-ffff', on: T3, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN })));
  assert.equal(prints.size, 3, 'a fingerprint stored for each key named');
  assert.equal(pairs.size, 2, 'a fingerprint stored for each pair');
  out.push((await h.app.inject({ method: 'GET', url: '/api/vpn/credentials' })).body);
  out.push((await h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { nordvpnToken: '' } })).body);
  const says = await whoseEverywhere(h, 'tag-5555-ffff');
  out.push(says.report, says.keepSays);
  for (const o of [...out, ...lines]) for (const print of [...prints, ...pairs]) assert.ok(!o.includes(print), `the fingerprint is out: ${o.slice(0, 120)}`);
  await h.close();
});


/** Core's real start on a database file (buildServer, as index.ts calls it), with its log lines. */
async function coreStart(file: string) {
  const { openDb } = await import('../src/db.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { buildServer } = await import('../src/server.ts');
  const lines: string[] = [];
  const db = openDb(file);
  const built = await buildServer(db, { logger: { level: 'info', stream: { write: (l: string) => void lines.push(l) } } } as never);
  const app = built.app;
  const secrets = new SecretsStore(db);
  const state = new StateStore(db);
  return {
    db,
    app,
    lines,
    secrets,
    state,
    /** What the engines are given at their next start (the manager's own reading of what is stored). */
    engines: () => (built.stack as unknown as { vpnConfig: () => Promise<Record<string, unknown> | null> }).vpnConfig(),
    read: async () => (await app.inject({ method: 'GET', url: '/api/vpn/credentials' })).json(),
    use: (payload: object) => app.inject({ method: 'POST', url: '/api/vpn/use', payload }),
    vpnLine: async () => ((await app.inject({ method: 'GET', url: '/api/state' })).json() as { lines: { machine: string; detail?: string; broken?: string[] }[] }).lines.find((l) => l.machine === 'VPN')!,
    /** The lines the start's step logged about the preshared key. */
    pskLines: () => lines.map((l) => JSON.parse(l).msg as string).filter((m) => /preshared/i.test(m)),
    close: async () => {
      await app.close();
      db.close();
    },
  };
}

/** An install of this version with Mullvad and its key, started once (whose key named), on a file of its own. */
async function mullvadInstall() {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const file = path.join(dir, `psk-${++n}.db`);
  const db = openDb(file);
  new SettingsStore(db).update({ vpn: MULLVAD } as never);
  new SecretsStore(db).set(MULLVAD_KEYS);
  db.close();
  return file;
}

test("an update rolled back: the released version saves another provider's key over AirVPN's pair; at Core's next start the preshared key is cleared before anything can start the engines, one line says so, and the engines get the other key alone", async () => {
  const { openDb } = await import('../src/db.ts');
  const { releasedVpnRoutes } = await import('./released-vpn.ts');
  const file = await mullvadInstall();
  // 1. This version: the owner moves to AirVPN in the new form, with its key and its preshared key, in one request.
  let core = await coreStart(file);
  const on = (await core.read()).tag;
  assert.equal((await core.use({ tag: T1, on, vpn: AIRVPN, ...AIR_PAIR })).statusCode, 200);
  const print = pairPrint(core.state);
  await core.close();
  // 2. Rolled back: on the released page he goes back to Mullvad and saves Mullvad's key (that route writes the
  //    private key and the address, and knows nothing of a preshared key).
  const db = openDb(file);
  const released = await releasedVpnRoutes(db);
  assert.equal((await released.patch(MULLVAD)).statusCode, 200);
  assert.equal((await released.cred(MULLVAD_KEYS)).statusCode, 200);
  await released.close();
  db.close();
  // 3. This version installs again: Core's real start.
  core = await coreStart(file);
  try {
    // Nothing has listened or been asked yet: buildServer has done its step long before anything starts the engines.
    assert.equal(core.secrets.get().wireguardPresharedKey, undefined, "AirVPN's preshared key is not kept with Mullvad's key");
    assert.equal(pairPrint(core.state), null, 'its fingerprint goes with it');
    const engines = await core.engines();
    assert.equal(engines?.provider, 'mullvad');
    assert.equal(engines?.wireguardPrivateKey, OTHER_PRIVATE, "Mullvad's own key");
    assert.equal('wireguardPresharedKey' in (engines ?? {}), false, 'and no preshared key');
    assert.equal((await core.read()).hasPresharedKey, false);
    const said = core.pskLines();
    assert.equal(said.length, 1, `one line says what was done: ${JSON.stringify(said)}`);
    assert.match(said[0], /cleared/);
    for (const l of core.lines) {
      assert.ok(!anyKey(l), 'a log line holds a key');
      assert.ok(typeof print === 'string' && !l.includes(print), 'a log line holds the fingerprint');
    }
    assert.deepEqual((await core.vpnLine()).broken, [], 'State now: nothing left to mark');
  } finally {
    await core.close();
  }
  // A later start has nothing to do and says nothing.
  core = await coreStart(file);
  assert.deepEqual(core.pskLines(), []);
  await core.close();
});

test('the same AirVPN key saved again by the released version keeps its preshared key at the next start', async () => {
  const { openDb } = await import('../src/db.ts');
  const { releasedVpnRoutes } = await import('./released-vpn.ts');
  const file = await mullvadInstall();
  let core = await coreStart(file);
  assert.equal((await core.use({ tag: T1, on: (await core.read()).tag, vpn: AIRVPN, ...AIR_PAIR })).statusCode, 200);
  await core.close();
  // Rolled back: the released page picks another country and saves AirVPN's own key again (without the preshared key).
  const db = openDb(file);
  const released = await releasedVpnRoutes(db);
  assert.equal((await released.patch({ serverCountries: 'Norway' })).statusCode, 200);
  assert.equal((await released.cred({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' })).statusCode, 200);
  await released.close();
  db.close();
  core = await coreStart(file);
  try {
    assert.equal(core.secrets.get().wireguardPresharedKey, PRESHARED, 'a true pair is kept');
    assert.equal((await core.engines())?.wireguardPresharedKey, PRESHARED);
    assert.deepEqual(core.pskLines(), []);
    assert.deepEqual((await core.vpnLine()).broken, []);
  } finally {
    await core.close();
  }
});

test('every write of this version that stores a preshared key stores the fingerprint of the pair with it, and a write that stores none removes it', async () => {
  const { presharedKeyStray } = await import('../src/vpn/stored.ts');
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const stray = () => presharedKeyStray({ state: h.state, secrets: h.secrets });
  const isPrint = (why: string) => {
    const p = pairPrint(h.state);
    assert.match(String(p), /^[0-9a-f]{12}$/, `${why}: a fingerprint of 12 hex characters`);
    assert.ok(!anyKey(String(p)), `${why}: not a key`);
    assert.equal(stray(), false, why);
    return p as string;
  };
  // The new route: a pair; a private key with none; the pair again; NordVPN over it.
  assert.equal((await h.use({ tag: T1, on: T0, vpn: AIRVPN, ...AIR_PAIR })).statusCode, 200);
  const first = isPrint('the new route with a pair');
  assert.equal((await h.use({ tag: T2, on: T1, vpn: MULLVAD, ...MULLVAD_KEYS })).statusCode, 200);
  assert.equal(pairPrint(h.state), null, 'the new route with a private key alone');
  assert.equal((await h.use({ tag: T3, on: T2, vpn: AIRVPN, ...AIR_PAIR, wireguardPresharedKey: OTHER_PRESHARED })).statusCode, 200);
  assert.notEqual(isPrint('another pair'), first, 'the fingerprint is of the pair, not of the private key alone');
  // What writes no key leaves it: "no VPN", the way back with the key kept, a place.
  const kept = pairPrint(h.state);
  assert.equal((await h.use({ tag: 'tag-4444-eeee', on: T3, vpn: { provider: 'none' } })).statusCode, 200);
  assert.equal((await h.use({ tag: 'tag-5555-ffff', on: 'tag-4444-eeee', vpn: AIRVPN })).statusCode, 200);
  assert.equal((await h.use({ tag: 'tag-6666-gggg', on: 'tag-5555-ffff', place: { serverCountries: 'Norway' } })).statusCode, 200);
  assert.equal(pairPrint(h.state), kept, '"no VPN", keep and a place write no key');
  assert.equal(h.secrets.get().wireguardPresharedKey, OTHER_PRESHARED);
  const nord = await withNord(nordKey, () => h.use({ tag: 'tag-7777-hhhh', on: 'tag-6666-gggg', vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }));
  assert.equal(nord.statusCode, 200, nord.body);
  assert.equal(pairPrint(h.state), null, 'a NordVPN token over a pair');
  assert.equal(h.secrets.get().wireguardPresharedKey, undefined);
  // The older key route of this version: a preshared key with its key; then none with it; NordVPN.
  const old = (payload: object) => h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload });
  await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn: AIRVPN } });
  assert.equal((await old(AIR_PAIR)).statusCode, 200);
  isPrint('the older route with a pair');
  assert.equal((await old({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' })).statusCode, 200);
  assert.equal(pairPrint(h.state), null, 'the older route with a private key alone');
  assert.equal((await old(AIR_PAIR)).statusCode, 200);
  isPrint('the older route with a pair again');
  await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn: { provider: 'nordvpn' } } });
  assert.equal((await withNord(nordKey, () => old({ nordvpnToken: TOKEN }))).statusCode, 200);
  assert.equal(pairPrint(h.state), null, 'a NordVPN token through the older route');
  assert.equal(stray(), false);
  await h.close();
});

test('a pair stored by this version stays through Core\'s starts: a restart, a change of the place, "no VPN" and back, and the older key route', async () => {
  const file = await mullvadInstall();
  let core = await coreStart(file);
  let tag = (await core.read()).tag;
  const step = async (why: string, body: object | null, psk = PRESHARED) => {
    if (body) {
      const r = await core.use({ ...body, tag: `tag-${why.replace(/[^a-z]/g, '').slice(0, 20)}-x`, on: tag });
      assert.equal(r.statusCode, 200, `${why}: ${r.body}`);
      tag = r.json().tag;
    }
    await core.close();
    core = await coreStart(file);
    assert.equal(core.secrets.get().wireguardPresharedKey, psk, `${why}: kept at the next start`);
    assert.deepEqual(core.pskLines(), [], `${why}: nothing said`);
    assert.deepEqual((await core.vpnLine()).broken, [], `${why}: nothing marked`);
  };
  await step('the pair stored', { vpn: AIRVPN, ...AIR_PAIR });
  assert.equal((await core.engines())?.wireguardPresharedKey, PRESHARED, 'the engines get it');
  await step('a restart', null);
  await step('a place', { place: { serverCountries: 'Norway' } });
  await step('no VPN', { vpn: { provider: 'none' } });
  await step('back with the key kept', { vpn: AIRVPN });
  // The older key route of this version, as a page from before uses it, with a new preshared key.
  const payload = { ...AIR_PAIR, wireguardPresharedKey: OTHER_PRESHARED };
  assert.equal((await core.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload })).statusCode, 200);
  await step('the older key route with its pair', null, OTHER_PRESHARED);
  assert.equal((await core.engines())?.wireguardPresharedKey, OTHER_PRESHARED);
  await core.close();
});

test("a preshared key not stored with the private key stored now is cleared at Core's next start, with one line in the log; State now marks it until then", async () => {
  const { openDb } = await import('../src/db.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const MARK = 'a preshared key is stored that was not stored with the private key stored now';
  const cases: [string, (db: import('../src/db.ts').Db) => void, boolean][] = [
    ['the preshared key alone written to the keys', (db) => new SecretsStore(db).set({ wireguardPresharedKey: OTHER_PRESHARED }), true],
    ['the private key alone written to the keys', (db) => new SecretsStore(db).set({ wireguardPrivateKey: OTHER_PRIVATE }), true],
    ['the private key written again, the same', (db) => new SecretsStore(db).set({ wireguardPrivateKey: PRIVATE }), false],
    ['a pair with no fingerprint at all (written to the keys alone, its fingerprint gone)', (db) => new StateStore(db).set('vpn.pskPair', null), true],
    ['no preshared key at all', (db) => new SecretsStore(db).set({ wireguardPresharedKey: '' }), false],
  ];
  for (const [why, write, cleared] of cases) {
    const file = await mullvadInstall();
    let core = await coreStart(file);
    assert.equal((await core.use({ tag: T1, on: (await core.read()).tag, vpn: AIRVPN, ...AIR_PAIR })).statusCode, 200);
    const print = pairPrint(core.state) as string;
    write(core.db);
    const psk = core.secrets.get().wireguardPresharedKey;
    assert.deepEqual((await core.vpnLine()).broken, cleared ? [MARK] : [], `${why}: State now before the start`);
    await core.close();
    core = await coreStart(file);
    try {
      assert.equal(core.secrets.get().wireguardPresharedKey, cleared ? undefined : psk, `${why}: the preshared key`);
      if (cleared) assert.equal(pairPrint(core.state), null, `${why}: its fingerprint`);
      assert.equal(core.pskLines().length, cleared ? 1 : 0, `${why}: ${JSON.stringify(core.pskLines())}`);
      assert.deepEqual((await core.vpnLine()).broken, [], `${why}: State now after the start`);
      assert.equal(new SettingsStore(core.db).get().vpn.otherProvider, 'airvpn', `${why}: nothing else changes`);
      for (const l of core.lines) assert.ok(!anyKey(l) && !l.includes(print) && !l.includes(OTHER_PRESHARED), `${why}: a log line holds a key or a fingerprint`);
    } finally {
      await core.close();
    }
  }
  // An install from before has no preshared key: the start's step does nothing there.
  const file = await mullvadInstall();
  const core = await coreStart(file);
  assert.deepEqual(core.pskLines(), []);
  assert.equal(core.secrets.get().wireguardPrivateKey, OTHER_PRIVATE);
  await core.close();
  void openDb;
});

test("a preshared key with no private key stored is cleared at Core's next start, with one line in the log; State now marks it until then", async () => {
  const { openDb } = await import('../src/db.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const MARK = 'a preshared key is stored that was not stored with the private key stored now';
  const cases: [string, () => Promise<string>][] = [
    // A pair stored by this version, then its private key taken away by a write to the keys alone.
    [
      'the private key of a pair removed',
      async () => {
        const file = await mullvadInstall();
        const core = await coreStart(file);
        assert.equal((await core.use({ tag: T1, on: (await core.read()).tag, vpn: AIRVPN, ...AIR_PAIR })).statusCode, 200);
        new SecretsStore(core.db).set({ wireguardPrivateKey: '' });
        await core.close();
        return file;
      },
    ],
    // Nothing stored at all, then a preshared key alone written to the keys.
    [
      'a preshared key alone on an install with no key',
      async () => {
        const file = path.join(dir, `psk-${++n}.db`);
        const db = openDb(file);
        new SecretsStore(db).set({ wireguardPresharedKey: OTHER_PRESHARED });
        db.close();
        return file;
      },
    ],
  ];
  for (const [why, make] of cases) {
    const file = await make();
    let core = await coreStart(file);
    try {
      assert.ok(!core.secrets.get().wireguardPrivateKey, `${why}: no private key`);
      assert.ok(!core.secrets.get().wireguardPresharedKey, `${why}: the preshared key is cleared`);
      assert.ok(pairPrint(core.state) === null, `${why}: and its fingerprint`);
      assert.equal(core.pskLines().length, 1, `${why}: one line says so: ${JSON.stringify(core.pskLines())}`);
      assert.match(core.pskLines()[0], /cleared/);
      for (const l of core.lines) assert.ok(!anyKey(l), `${why}: a log line holds a key`);
      assert.ok(!((await core.vpnLine()).broken ?? []).includes(MARK), `${why}: State now after the start`);
    } finally {
      await core.close();
    }
    // State now marks such a key while it is there (written again while Core runs; the next start clears it again).
    core = await coreStart(file);
    new SecretsStore(core.db).set({ wireguardPresharedKey: OTHER_PRESHARED });
    assert.ok(((await core.vpnLine()).broken ?? []).includes(MARK), `${why}: State now before the start`);
    await core.close();
    core = await coreStart(file);
    assert.ok(!core.secrets.get().wireguardPresharedKey, `${why}: cleared again`);
    await core.close();
  }
});

test("the start's clear of a stray preshared key is one transaction: when a write of it fails nothing is half done, the error is in the log without a key or a fingerprint, State now marks the key, Core goes on, and the next start clears it", async () => {
  const { SecretsStore } = await import('../src/secrets.ts');
  const MARK = 'a preshared key is stored that was not stored with the private key stored now';
  // Each of the clear's two writes failing in turn (a database that cannot be written there).
  const failing: [string, { prototype: object }, (first: unknown) => boolean][] = [
    ['the fingerprint', StateStore, (key) => key === 'vpn.pskPair'],
    ['the preshared key', SecretsStore, (patch) => !!patch && typeof patch === 'object' && 'wireguardPresharedKey' in patch],
  ];
  for (const [what, store, fails] of failing) {
    const file = await mullvadInstall();
    let core = await coreStart(file);
    assert.equal((await core.use({ tag: T1, on: (await core.read()).tag, vpn: AIRVPN, ...AIR_PAIR })).statusCode, 200);
    const print = pairPrint(core.state) as string;
    // A version from before writes another private key and leaves AirVPN's preshared key.
    new SecretsStore(core.db).set({ wireguardPrivateKey: OTHER_PRIVATE });
    await core.close();
    const proto = store.prototype as { set: (...a: unknown[]) => unknown };
    const real = proto.set;
    proto.set = function (this: unknown, ...a: unknown[]) {
      if (fails(a[0])) throw new Error('disk I/O error');
      return real.apply(this, a);
    };
    try {
      core = await coreStart(file);
    } finally {
      proto.set = real;
    }
    try {
      assert.ok(core.secrets.get().wireguardPresharedKey === PRESHARED, `${what} failing: the preshared key stays`);
      assert.ok(pairPrint(core.state) === print, `${what} failing: and so does its fingerprint`);
      assert.ok(core.secrets.get().wireguardPrivateKey === OTHER_PRIVATE, `${what} failing: the private key is untouched`);
      const said = core.lines.map((l) => JSON.parse(l) as { level: number; msg: string }).filter((l) => /preshared/i.test(l.msg));
      assert.equal(said.length, 1, `${what} failing: ${JSON.stringify(said.map((l) => l.msg))}`);
      assert.equal(said[0].level, 50, `${what} failing: an error`);
      assert.match(said[0].msg, /could not be checked/);
      for (const l of core.lines) assert.ok(!anyKey(l) && !l.includes(print), `${what} failing: a log line holds a key or a fingerprint`);
      assert.deepEqual((await core.vpnLine()).broken, [MARK], `${what} failing: State now marks the key`);
      // Core goes on: its routes answer.
      assert.equal((await core.read()).vpn.otherProvider, 'airvpn');
    } finally {
      await core.close();
    }
    core = await coreStart(file);
    try {
      assert.ok(!core.secrets.get().wireguardPresharedKey, `${what} failing: the next start clears it`);
      assert.ok(pairPrint(core.state) === null, 'and its fingerprint');
      assert.equal(core.pskLines().length, 1);
      assert.deepEqual((await core.vpnLine()).broken, []);
    } finally {
      await core.close();
    }
  }
});

test('a write through each older route gives the tag a new value, and the old key route never names whose key it stored', async () => {
  const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
  const patch = await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn: { serverCountries: 'Norway' } } });
  assert.equal(patch.statusCode, 200);
  const afterPatch = h.stored().tag;
  assert.ok(typeof afterPatch === 'string' && afterPatch !== T0, 'PATCH with a vpn: a new tag');
  assert.equal((await h.use({ tag: T1, on: T0, vpn: { provider: 'none' } })).statusCode, 409, 'a request made before it is stale');
  // A change of another setting leaves the tag.
  await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { language: 'en' } });
  assert.equal(h.stored().tag, afterPatch);

  // The old form picks AirVPN, then saves its key: stored, with a new tag, and whose it is, is not known.
  await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn: { otherProvider: 'airvpn' } } });
  const afterPick = h.stored().tag;
  const save = await h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED } });
  assert.equal(save.statusCode, 200, save.body);
  assert.deepEqual(save.json(), { ok: true });
  assert.notEqual(h.stored().tag, afterPick, 'a key saved: a new tag');
  assert.equal(h.stored().keys.wireguardPrivateKey, PRIVATE, 'the key is stored');
  assert.equal(h.stored().keyFor, 'unknown');
  // NordVPN through the old route: the same.
  await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn: { provider: 'nordvpn' } } });
  const res = await withNord(nordKey, () => h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { nordvpnToken: TOKEN } }));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(h.stored().keys.wireguardPrivateKey, NORD_KEY);
  assert.equal(h.stored().keyFor, 'unknown');
  // The tags home makes itself are tags the page can send its requests on; keep is refused, a new token is taken.
  const tag = h.stored().tag as string;
  assert.match(tag, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal((await h.use({ tag: T2, on: tag, vpn: { provider: 'nordvpn' } })).statusCode, 409);
  assert.equal((await withNord(nordKey, () => h.use({ tag: T2, on: tag, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }))).statusCode, 200);
  assert.equal(h.stored().keyFor, 'nordvpn');
  await h.close();
});

test("a key saved through the old route is never called any provider's, whatever was written before it: keep and the picker are refused, and State now says whose it is is not known", async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const AIR_KEYS = { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32', wireguardPresharedKey: PRESHARED };
  const AIR_STORED: World = { vpn: AIRVPN, keys: AIR_KEYS, keyFor: 'other:airvpn', tag: T0 };
  type H = Awaited<ReturnType<typeof home>>;
  const newMullvad = async (h: H) => (await h.use({ tag: T1, on: T0, vpn: MULLVAD, ...MULLVAD_KEYS })).statusCode;
  const patch = async (h: H, vpn: object) => (await h.app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn } })).statusCode;
  const oldSave = async (h: H, keys: object) => (await h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: keys })).statusCode;
  const airSave = { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' };
  const mullSave = MULLVAD_KEYS;
  const cases: [string, World, (h: H) => Promise<number[]>][] = [
    // The phone, on a page from before with its AirVPN form open, saves AirVPN's key after the laptop's new page
    // stored Mullvad.
    ['the new page wrote, then one old save', AIR_STORED, async (h) => [await newMullvad(h), await oldSave(h, airSave)]],
    // Its answer is lost and Verify is tapped again: the second save comes after a write of the older route itself.
    ['the new page wrote, then Verify tapped twice', AIR_STORED, async (h) => [await newMullvad(h), await oldSave(h, airSave), await oldSave(h, airSave)]],
    // The released picker stands next to the open form: its pick sends a place only.
    ['the new page wrote, the old picker picked, then the old save', AIR_STORED, async (h) => [await newMullvad(h), await patch(h, { serverCountries: 'Norway', serverCity: null }), await oldSave(h, airSave)]],
    // A whole old flow: the released card or list (its whole copy of the choice), then the released Verify.
    ['a whole old flow: the old pick, then the old save', AIR_STORED, async (h) => [await patch(h, MULLVAD), await oldSave(h, mullSave)]],
    // Nothing written since the update.
    ['nothing tagged yet, then an old save', { vpn: MULLVAD }, async (h) => [await oldSave(h, mullSave)]],
  ];
  for (const [why, w, steps] of cases) {
    const h = await home(w);
    for (const code of await steps(h)) assert.equal(code, 200, why);
    const s = h.stored();
    assert.ok(s.keys.wireguardPrivateKey, `${why}: the key is stored`);
    assert.equal(s.keyFor, 'unknown', why);
    assert.equal((await h.read()).keyFor, 'unknown', why);
    const tag = s.tag as string;
    const keep = await h.use({ tag: T3, on: tag, vpn: s.vpn });
    assert.equal(keep.statusCode, 409, `${why}: keep`);
    assert.deepEqual(keep.json(), { error: 'key_missing' });
    const pick = await h.use({ tag: T3, on: tag, place: { serverCountries: 'Finland' } });
    assert.equal(pick.statusCode, 409, `${why}: the picker`);
    assert.equal(h.stored().tag, tag, `${why}: nothing stored`);
    const vpn = s.vpn as { provider: string; otherProvider?: string };
    const line = stateNow({ now: Date.now(), holds: [], engines: { phase: 'ready' }, get: (k: string) => h.state.get(k), vpn: { ...vpn, hasKey: true, keyFor: storedVpn.whoseKey(h) } } as never).find((x) => x.machine === 'VPN')!;
    assert.equal(line.detail, 'a key is stored, whose is not known', why);
    assert.deepEqual(line.broken, [], why);
    // Typed once in the new form, the key is the provider's own again.
    const typed = await h.use({ tag: T3, on: tag, vpn: MULLVAD, ...MULLVAD_KEYS });
    assert.equal(typed.statusCode, 200, `${why}: ${typed.body}`);
    assert.equal(h.stored().keyFor, 'other:mullvad', why);
    await h.close();
  }
  // NordVPN's own token through the old route, whatever was written before: the same.
  for (const tag of [T0, undefined]) {
    const n = await home({ vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY }, keyFor: 'nordvpn', tag });
    const res = await withNord(nordKey, () => n.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { nordvpnToken: TOKEN } }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(n.stored().keyFor, 'unknown', `NordVPN, tag ${tag ?? 'none'}`);
    assert.equal((await n.use({ tag: T1, on: n.stored().tag as string, vpn: { provider: 'nordvpn' } })).statusCode, 409);
    await n.close();
  }
});

test("the old key route's write is one transaction: one that throws half way stores nothing of it", async () => {
  for (const failOn of ['vpn.keyFor', 'vpn.tag']) {
    const h = await home({ vpn: MULLVAD, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 });
    const before = h.stored();
    h.state.failOn = failOn;
    const res = await h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' } });
    assert.equal(res.statusCode, 500, failOn);
    assert.ok(h.state.sets.includes(failOn), `${failOn}: the write got that far`);
    h.state.failOn = null;
    assert.deepEqual(h.stored(), before, `${failOn}: nothing of the write is stored`);
    await h.close();
  }
});

test('a refusal of the old key route leaves the keys, whose key and the tag as they were', async () => {
  const other = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE, wireguardPresharedKey: PRESHARED }, keyFor: 'other:airvpn', tag: T0 });
  const before = other.stored();
  for (const [payload, error] of [
    [{}, 'key_required'],
    [{ wireguardPrivateKey: 'not a key' }, 'private_key_invalid'],
    [{ wireguardPrivateKey: OTHER_PRIVATE, wireguardPresharedKey: 'not a key' }, 'preshared_key_invalid'],
  ] as const) {
    const res = await other.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload });
    assert.equal(res.statusCode, 400, error);
    assert.deepEqual(res.json(), { error });
    assert.deepEqual(other.stored(), before, `${error}: nothing stored, the tag as it was`);
  }
  assert.deepEqual(other.state.sets, [], 'not one write to the state store');
  await other.close();

  const nord = await home({ vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY }, keyFor: 'nordvpn', tag: T0 });
  const was = nord.stored();
  const none = await nord.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: {} });
  assert.deepEqual(none.json(), { error: 'token_required' });
  const refused = await withNord(() => new Response('', { status: 401 }), () => nord.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { nordvpnToken: 'u'.repeat(64) } }));
  assert.deepEqual(refused.json(), { error: 'nordvpn_token_invalid' });
  assert.deepEqual(nord.stored(), was);
  assert.deepEqual(nord.state.sets, []);
  await nord.close();
});

test('the old key route with "no VPN" or nothing stored refuses as changed and stores nothing: a page from before is never told a key was saved that is not', async () => {
  for (const [why, w] of [
    ['no VPN', { vpn: { provider: 'none' }, keys: MULLVAD_KEYS, keyFor: 'other:mullvad', tag: T0 }],
    ['nothing chosen', { tag: T0 }],
    ['nothing chosen, nothing tagged', {}],
  ] as [string, World][]) {
    const h = await home(w);
    const before = h.stored();
    for (const payload of [{ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.9.9.9/32' }, { nordvpnToken: TOKEN }, {}]) {
      const res = await withNord(nordKey, () => h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload }));
      assert.equal(res.statusCode, 409, `${why}: ${res.body}`);
      assert.deepEqual(res.json(), { error: 'vpn_changed' }, why);
      assert.deepEqual(h.stored(), before, `${why}: nothing stored, the tag as it was`);
    }
    assert.deepEqual(h.state.sets, [], `${why}: not one write to the state store`);
    await h.close();
  }
});

test('an old key route NordVPN token whose wait outlasted another write is not stored', async () => {
  const h = await home({ vpn: { provider: 'nordvpn' }, keys: { nordvpnToken: TOKEN, wireguardPrivateKey: NORD_KEY }, keyFor: 'nordvpn', tag: T0 });
  const nord = fakeNord();
  try {
    const slow = h.app.inject({ method: 'POST', url: '/api/vpn/credentials', payload: { nordvpnToken: 'u'.repeat(64) } });
    await until(() => nord.calls.length === 1);
    assert.equal((await h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn', serverCountries: 'Germany' } })).statusCode, 200);
    nord.key(0, PRIVATE);
    const res = await slow;
    assert.equal(res.statusCode, 409);
  } finally {
    nord.restore();
  }
  assert.equal(h.stored().keys.wireguardPrivateKey, NORD_KEY);
  assert.equal(h.stored().keys.nordvpnToken, TOKEN);
  assert.equal(h.stored().tag, T1);
  await h.close();
});

test('no answer and no log line holds a key or a token, and each stored choice is one line in the log', async () => {
  const lines: string[] = [];
  const h = await home({ vpn: AIRVPN, keys: { wireguardPrivateKey: PRIVATE, wireguardPresharedKey: PRESHARED }, keyFor: 'other:airvpn', tag: T0, lines, holds: [] });
  const bodies: string[] = [];
  const r1 = await withNord(nordKey, () => h.use({ tag: T1, on: T0, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }));
  bodies.push(r1.body);
  const r2 = await h.use({ tag: T2, on: T1, vpn: AIRVPN, wireguardPrivateKey: PRIVATE, wireguardPresharedKey: PRESHARED, wireguardAddresses: '10.99.99.99/32' });
  bodies.push(r2.body);
  const r3 = await h.use({ tag: T3, on: T2, vpn: { ...AIRVPN, serverCountries: 'Sweden' } });
  bodies.push(r3.body);
  bodies.push((await h.use({ tag: 'tag-4444-eeee', on: T0, vpn: AIRVPN, wireguardPrivateKey: OTHER_PRIVATE })).body);
  bodies.push((await h.use({ tag: 'tag-4444-eeee', on: T3, vpn: AIRVPN, wireguardPrivateKey: OTHER_PRIVATE, wireguardPresharedKey: 'x' })).body);
  bodies.push((await withNord(() => new Response('', { status: 401 }), () => h.use({ tag: 'tag-4444-eeee', on: T3, vpn: { provider: 'nordvpn' }, nordvpnToken: TOKEN }))).body);
  bodies.push((await h.app.inject({ method: 'GET', url: '/api/vpn/credentials' })).body);
  for (const b of bodies) assert.ok(!anyKey(b), `an answer holds a key: ${b.slice(0, 80)}`);
  for (const l of lines) assert.ok(!anyKey(l), 'a log line holds a key');
  const stored = lines.filter((l) => /VPN choice stored/.test(l)).map((l) => JSON.parse(l).msg as string);
  assert.equal(stored.length, 3);
  assert.match(stored[0], /nordvpn.*new key.*engines started/);
  assert.match(stored[1], /other:airvpn.*new key/);
  assert.match(stored[2], /other:airvpn.*key kept/);
  await h.close();
});
