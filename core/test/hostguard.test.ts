// The address check (system/hostguard.ts): a foreign page can neither read Core through a name made to point at the
// Mac (DNS rebinding) nor send it a change from another site; every way the owner reaches Core keeps working.
// All names here are made up.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostguard-'));
process.env.CINEHARBOR_DATA_DIR = path.join(top, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR);
delete process.env.CINEHARBOR_DOMAIN;

const { hostGuard, judge, hostGuardLine, guardRecordNow, HOSTGUARD_KEY, HOST_RULE_MODE_KEY, ORIGIN_RULE_MODE_KEY, LEARNED_MAX } = await import('../src/system/hostguard.ts');
type Rec = import('../src/system/hostguard.ts').GuardRecord;

const CHROME = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36';
const TUNNEL = 'home.example-family.org';

/** A small server with the guard as its first hook, the way server.ts and handedover.ts add it. */
function guarded(stored: Record<string, unknown> = { 'remote.domain': 'example-family.org' }, now = () => Date.now(), tunnelSet = false) {
  // The change check switched on, as a later version's default (this one only reports): the cases below test the rule.
  const store = new Map<string, unknown>(Object.entries({ [ORIGIN_RULE_MODE_KEY]: 'enforce', ...stored }));
  const logs: string[] = [];
  const g = hostGuard({ get: <T>(k: string) => (store.get(k) as T) ?? null, set: (k, v) => void store.set(k, JSON.parse(JSON.stringify(v))), log: (m) => logs.push(m), now, tunnelSet: () => tunnelSet });
  const app = Fastify({ logger: false });
  app.addHook('onRequest', g.hook);
  app.get('/api/settings', async () => ({ ok: true }));
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/cast/stream/:id', async () => 'video');
  app.get('/open/plex', async () => 'plex');
  app.post('/api/remote/disable', async () => ({ ok: true }));
  app.post('/api/diagnostics/send', async () => ({ ok: true }));
  app.post('/api/app/log', async () => ({ ok: true }));
  app.delete('/api/offline/:id', async () => ({ ok: true }));
  app.get('/', async (_r, reply) => reply.type('text/html').send('<html>app</html>'));
  return { app, store, logs, g };
}

/** The Host check switched on (a later version's default; this one only reports). */
const ENFORCE = { 'remote.domain': 'example-family.org', [HOST_RULE_MODE_KEY]: 'enforce' };
const page = (host: string, extra: Record<string, string> = {}) => ({ host, 'user-agent': CHROME, ...extra });
const same = (host: string, scheme = 'http') => ({ ...page(host), origin: `${scheme}://${host}` });

test('with the Host check on, a page on a rebound name is refused, on a read as well as on a change, and the page asked by its address says why in both languages', async () => {
  const { app } = guarded(ENFORCE);
  const rebound = 'evil-rebind.example.net:8480';
  const read = await app.inject({ url: '/api/settings', headers: page(rebound) });
  assert.equal(read.statusCode, 403);
  assert.deepEqual(read.json(), { error: 'address_refused' });
  const change = await app.inject({ method: 'POST', url: '/api/remote/disable', headers: same(rebound) });
  assert.equal(change.statusCode, 403, 'its Origin equals its Host, and still the name is not the Mac’s');
  const html = await app.inject({ url: '/', headers: { ...page(rebound), accept: 'text/html,*/*' } });
  assert.equal(html.statusCode, 403);
  assert.match(html.body, /usual address/);
  assert.match(html.body, /dir="rtl"/);
  // Over https a browser says it with Sec-Fetch headers even when its user agent were changed.
  assert.equal((await app.inject({ url: '/api/settings', headers: { host: 'evil-rebind.example.net', 'sec-fetch-mode': 'cors', 'user-agent': 'x' } })).statusCode, 403);
});

test('the web page by IP, IPv6, a .local name, a bare name, localhost and the outside address is answered, reads and changes', async () => {
  const { app } = guarded();
  for (const host of ['192.168.1.20:8480', '100.101.102.103:8480', '[fd00::20]:8480', 'studio-mini.local:8480', 'studio-mini:8480', 'localhost:8480', '127.0.0.1:8480', 'media.home.arpa:8480', 'box.lan:8480', TUNNEL]) {
    const scheme = host === TUNNEL ? 'https' : 'http';
    assert.equal((await app.inject({ url: '/api/settings', headers: page(host) })).statusCode, 200, `read on ${host}`);
    // A bodiless POST and a sendBeacon are the same to Core: a POST with the page's own Origin.
    assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: same(host, scheme) })).statusCode, 200, `change on ${host}`);
  }
  // The outside address through cloudflared, with an explicit default port in the Origin's place.
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page(TUNNEL), origin: `https://${TUNNEL}`, 'sec-fetch-site': 'same-origin' } })).statusCode, 200);
});

test('a change from another site is refused: a foreign Origin, Origin null, and Sec-Fetch-Site cross-site or same-site', async () => {
  const { app } = guarded();
  const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('192.168.1.20:8480'), ...headers } });
  assert.equal((await post({ origin: 'https://attacker.example.com' })).statusCode, 403);
  assert.equal((await post({ origin: 'null' })).statusCode, 403);
  assert.equal((await post({ origin: 'http://192.168.1.20:9999' })).statusCode, 403, 'another port is another site');
  assert.equal((await post({ origin: 'http://studio-mini.local:8480' })).statusCode, 403, 'another of the Mac’s names is still another origin');
  // Through the outside address: no Origin seen (a no-cors form), but the browser says cross-site.
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page(TUNNEL), 'sec-fetch-site': 'cross-site' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page(TUNNEL), origin: 'https://blog.example-family.org', 'sec-fetch-site': 'same-site' } })).statusCode, 403);
});

test('callers that are not a browser keep working: the Android app’s code, the menu bar, curl and the tests', async () => {
  const { app } = guarded();
  const dalvik = 'Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8 Build/AP2A)';
  // The Android app's own requests (PlaybackService, SoundHttp, OfflineHttp), on any name the owner gave it.
  assert.equal((await app.inject({ method: 'POST', url: '/api/app/log', headers: { host: 'mac.my-own-dns.example:8480', 'user-agent': dalvik, 'content-type': 'application/json' }, payload: '{}' })).statusCode, 200);
  // (A DELETE with a form content type: this small server has no form parser, so only "not refused" is asked.)
  assert.notEqual((await app.inject({ method: 'DELETE', url: '/api/offline/7', headers: { host: '192.168.1.20:8480', 'user-agent': dalvik, 'x-cineharbor-device': 'phone-1', 'content-type': 'application/x-www-form-urlencoded' } })).statusCode, 403);
  // The menu bar sends its diagnostics with no Origin.
  assert.equal((await app.inject({ method: 'POST', url: '/api/diagnostics/send', headers: { host: '127.0.0.1:8480', 'user-agent': 'node' } })).statusCode, 200);
  // install.sh: curl http://localhost:8480/api/health
  assert.equal((await app.inject({ url: '/api/health', headers: { host: 'localhost:8480', 'user-agent': 'curl/8.7.1' } })).statusCode, 200);
  // The tests' own inject(): Host localhost, no Origin.
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable' })).statusCode, 200);
});

test('reads with a foreign Origin are not refused: Cast receivers, AirPlay and Telegram’s link through the outside address', async () => {
  const { app } = guarded();
  const cast = { host: '192.168.1.20:8480', origin: 'https://www.gstatic.com', 'user-agent': 'Mozilla/5.0 (X11; Linux armv7l) CrKey/1.56' };
  for (const method of ['GET', 'HEAD', 'OPTIONS'] as const) {
    const r = await app.inject({ method, url: '/api/cast/stream/1', headers: cast });
    assert.notEqual(r.statusCode, 403, `Cast ${method}`);
  }
  assert.equal((await app.inject({ url: '/api/cast/stream/1', headers: { host: '192.168.1.20:8480', 'user-agent': 'AppleCoreMedia/1.0' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/open/plex', headers: { ...page(TUNNEL), 'cf-access-jwt-assertion': 'x', referer: 'https://t.me/' } })).statusCode, 200);
});

test('the outside address set up just now is accepted within seconds, without a restart', async () => {
  let t = 1_000_000;
  const { app, store } = guarded({ [HOST_RULE_MODE_KEY]: 'enforce' }, () => t);
  const host = 'home.new-place.example';
  assert.equal((await app.inject({ url: '/api/settings', headers: page(host) })).statusCode, 403);
  store.set('remote.domain', 'new-place.example');
  t += 6_000;
  assert.equal((await app.inject({ url: '/api/settings', headers: page(host) })).statusCode, 200);
});

test('a name of the owner’s own DNS that the Android app looks at from home is learned, so its page opens there; a browser cannot teach one', async () => {
  const { app, store } = guarded(ENFORCE);
  const name = 'mac.my-own-dns.example';
  const host = `${name}:8480`;
  assert.equal((await app.inject({ url: '/', headers: page(host) })).statusCode, 403);
  // A browser's look (Mozilla) does not teach it, nor the app from outside the home network.
  await app.inject({ url: '/api/health', headers: page(host), remoteAddress: '192.168.1.40' });
  await app.inject({ url: '/api/health', headers: { host, 'user-agent': 'Dalvik/2.1.0 (Linux; U; Android 14)' }, remoteAddress: '203.0.113.9' });
  assert.equal((await app.inject({ url: '/api/settings', headers: page(host) })).statusCode, 403);
  await app.inject({ url: '/api/health', headers: { host, 'user-agent': 'Dalvik/2.1.0 (Linux; U; Android 14)' }, remoteAddress: '192.168.1.40' });
  assert.equal((await app.inject({ url: '/api/settings', headers: page(host) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: same(host) })).statusCode, 200);
  assert.deepEqual((store.get(HOSTGUARD_KEY) as Rec).learned, [name], 'kept over a restart');
  for (let i = 0; i < LEARNED_MAX + 2; i++) await app.inject({ url: '/api/health', headers: { host: `n${i}.my-own-dns.example`, 'user-agent': 'Dalvik/2.1.0' }, remoteAddress: '10.0.0.5' });
  assert.equal((store.get(HOSTGUARD_KEY) as Rec).learned!.length, LEARNED_MAX);
});

test('refusals are counted and saved, logged once an hour per kind with the shape of the address only, and State now says them', async () => {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const { app, store, logs } = guarded(ENFORCE, () => t);
  for (let i = 0; i < 3; i++) await app.inject({ url: '/api/settings', headers: page('evil-rebind.example.net:8480') });
  await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('192.168.1.20:8480'), origin: 'https://attacker.example.com' } });
  assert.equal(logs.length, 2, 'one line per kind');
  assert.ok(logs.every((l) => !/evil-rebind|attacker|192\.168/.test(l)), logs.join('\n'));
  assert.match(logs[0], /host: other \.net/);
  t += 2 * 60_000;
  await app.inject({ url: '/api/settings', headers: page('evil-rebind.example.net:8480') });
  const rec = store.get(HOSTGUARD_KEY) as Rec;
  assert.equal(rec.refused, 5);
  const line = hostGuardLine(rec, t)!;
  assert.match(line.state, /^Host check on; refused 5 since 2026-12-01T10:00:00/);
  assert.match(line.state, /last: host on GET \/api\/settings \(host: other \.net\)/);
  assert.deepEqual(line.broken, [], 'an attack refused is the check working, not broken');
});

test('State now marks it broken when the owner’s own page was refused, and when the outside address came without Cloudflare Access', async () => {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const { app, store, g } = guarded(undefined, () => t);
  // A page on the Mac's .local name sending to its IP: both the Mac's, and refused.
  await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('192.168.1.20:8480'), origin: 'http://studio-mini.local:8480' } });
  // Through cloudflared with no Access mark.
  await app.inject({ url: '/api/settings', headers: page(TUNNEL) });
  // On the LAN with the same name (a split DNS), with its port: not through cloudflared, not counted.
  await app.inject({ url: '/api/settings', headers: page(`${TUNNEL}:8480`) });
  t += 61_000;
  await app.inject({ url: '/api/settings', headers: { ...page(TUNNEL), 'cf-access-jwt-assertion': 'x' } });
  g.flush();
  const rec = store.get(HOSTGUARD_KEY) as Rec;
  assert.equal(rec.noAccess?.count, 1);
  const line = hostGuardLine(rec, t)!;
  assert.equal(line.broken.length, 2, line.broken.join('\n'));
  assert.match(line.broken[0], /owner's own access/);
  assert.match(line.broken[1], /no longer be protected/);
  assert.equal(hostGuardLine(rec, t + 25 * 3_600_000)!.broken.length, 1, 'the Access mark missing a day ago is no longer marked');
  assert.equal(hostGuardLine(null, t), null);
});

test('the rules themselves: Host with a final dot, an uppercase name, and a bad Origin', () => {
  assert.equal(judge('GET', { host: 'Studio-Mini.LOCAL.:8480', 'user-agent': CHROME }, null), null);
  assert.equal(judge('POST', { host: 'studio-mini.local:8480', origin: 'not a url', 'user-agent': CHROME }, null), 'origin_mismatch');
  assert.equal(judge('POST', { host: 'studio-mini.local', origin: 'http://studio-mini.local:80' }, null), null);
  assert.equal(judge('GET', { 'user-agent': CHROME }, null), null, 'no Host at all (HTTP/1.0)');
});

test('through the real server, while both checks only report: a rebound name and a change from another site are only counted, the IP answered, a POST with no Origin goes through', async () => {
  const { buildServer } = await import('../src/server.ts');
  const { openDb } = await import('../src/db.ts');
  const built = await buildServer(openDb(':memory:'), { logger: false });
  const app = built.app;
  assert.equal((await app.inject({ url: '/api/version', headers: page('evil-rebind.example.net:8480') })).statusCode, 200, 'the Host check only reports');
  assert.equal((await app.inject({ url: '/api/version', headers: page('192.168.1.20:8480') })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/health', headers: { host: 'localhost:8480', 'user-agent': 'curl/8.7.1' } })).statusCode, 200);
  const foreign = await app.inject({ method: 'POST', url: '/api/diagnostics/remote', headers: { ...page('192.168.1.20:8480'), origin: 'https://attacker.example.com', 'content-type': 'application/json' }, payload: '{"token":"x"}' });
  assert.notEqual(foreign.statusCode, 403, 'the change check only reports in this release');
  const state = (await app.inject({ url: '/api/state' })).json() as { lines: { machine: string; state: string }[] };
  assert.match(state.lines.find((l) => l.machine === 'Address check')?.state ?? '', /^Host check reports only; nothing refused; the Host check would have refused 1 since .*; the change check would have refused 1 since .*origin_mismatch on POST \/api\/diagnostics\/remote \(host: ip, origin: other \.com\)/);
  await app.close();
  assert.equal(guardRecordNow(() => null), null, 'a closed server’s guard is no longer read as the running one');
});

test('the handed-over page is guarded too', async () => {
  const { buildHandedOver } = await import('../src/system/handedover.ts');
  const { openDb } = await import('../src/db.ts');
  const db = openDb(path.join(fs.mkdtempSync(path.join(top, 'ho-')), 'cineharbor.db'));
  const { app, stop } = await buildHandedOver({ db, docker: async () => '', uuid: async () => 'AAAA', restart: () => {}, log: () => {} });
  assert.equal((await app.inject({ url: '/api/settings', headers: page('evil-rebind.example.net:8480') })).statusCode, 200, 'counted only, as in the whole Core');
  assert.notEqual((await app.inject({ method: 'POST', url: '/api/move-mac/undo', headers: { ...page('192.168.1.20:8480'), origin: 'https://attacker.example.com' } })).statusCode, 403, 'counted only, as in the whole Core');
  assert.equal((await app.inject({ url: '/api/settings', headers: page('studio-mini.local:8480') })).statusCode, 200);
  const state = (await app.inject({ url: '/api/state' })).json() as { lines: { machine: string; state: string }[] };
  assert.match(state.lines.find((l) => l.machine === 'Address check')?.state ?? '', /would have refused 1/);
  stop();
  await app.close();
});

test('in this first release the Host check only reports: a rebound name is answered and counted as what it would refuse; a change from another site is still refused', async () => {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const { app, store, logs, g } = guarded(undefined, () => t);
  assert.equal((await app.inject({ url: '/api/settings', headers: page('evil-rebind.example.net:8480') })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings', headers: page('evil-rebind.example.net:8480') })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('evil-rebind.example.net:8480'), origin: 'https://attacker.example.com' } })).statusCode, 403, 'Rule B is on');
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('192.168.1.20:8480'), origin: 'null' } })).statusCode, 403);
  g.flush();
  const rec = store.get(HOSTGUARD_KEY) as Rec;
  assert.equal(rec.would?.count, 3, 'the POST would have been refused by the Host check too');
  assert.equal(rec.refused, 2);
  assert.ok(logs.some((l) => /would refuse GET \/api\/settings \(host: other \.net\)/.test(l)), logs.join('\n'));
  assert.equal(logs.filter((l) => /would refuse/.test(l)).length, 1, 'once an hour');
  const line = hostGuardLine(rec, t)!;
  assert.match(line.state, /^Host check reports only; refused 2 since .*; the Host check would have refused 3 since 2026-12-01T10:00:00/);
  assert.deepEqual(line.broken, []);
});

test('a page whose own Origin is a name the check does not know is counted as "would refuse your own page", by the shape of the name', async () => {
  const { app, store, g } = guarded();
  // A laptop's browser on a router's name, a Tailscale name and a name under the owner's domain on the LAN.
  for (const host of ['mac.fritz.box:8480', 'studio.tail1234.ts.net:8480', 'studio.tail1234.ts.net:8480', 'mac.example-family.org:8480']) {
    assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: same(host) })).statusCode, 200, host);
  }
  // A read with no Origin on such a name is counted as would-refuse, but not as the owner's own page.
  await app.inject({ url: '/api/settings', headers: page('other.example.net:8480') });
  g.flush();
  const rec = store.get(HOSTGUARD_KEY) as Rec;
  assert.deepEqual(Object.fromEntries(Object.entries(rec.ownWould ?? {}).map(([k, v]) => [k, v.count])), { 'other .box': 1, 'other .net': 2, 'other .org': 1 });
  const line = hostGuardLine(rec, Date.now())!;
  assert.match(line.detail ?? '', /would refuse a page on its own address: other \.box ×1, other \.net ×2, other \.org ×1/);
});

test('a tunnel set up with no domain known: the Host check lets everything through even when switched on, and State now says to set the name', async () => {
  const { app, store, g } = guarded({ [HOST_RULE_MODE_KEY]: 'enforce' }, undefined, true);
  // Through cloudflared on the outside name the guard cannot know (a setup from before the domain was stored).
  assert.equal((await app.inject({ url: '/api/settings', headers: page('home.old-setup.example', { 'cf-access-jwt-assertion': 'x' }) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: same('home.old-setup.example', 'https') })).statusCode, 200);
  g.flush();
  const line = hostGuardLine(store.get(HOSTGUARD_KEY) as Rec, Date.now())!;
  assert.ok(line.broken.some((b) => /the outside address's name is not known: set it in Settings → Remote access/.test(b)), line.broken.join('\n'));
  // Once the domain is stored, the mark goes.
  store.set('remote.domain', 'old-setup.example');
  const later = guarded({ 'remote.domain': 'old-setup.example', [HOSTGUARD_KEY]: store.get(HOSTGUARD_KEY), [HOST_RULE_MODE_KEY]: 'enforce' }, undefined, true);
  await later.app.inject({ url: '/api/settings', headers: page('home.old-setup.example', { 'cf-access-jwt-assertion': 'x' }) });
  later.g.flush();
  assert.ok(!hostGuardLine(later.store.get(HOSTGUARD_KEY) as Rec, Date.now())!.broken.some((b) => /not known/.test(b)));
});

test('a request through Cloudflare Access that the Host check refuses, or would, is called out, and the Access header never lets it through', async () => {
  const { app, store, g } = guarded(ENFORCE);
  const r = await app.inject({ url: '/api/settings', headers: page('home.another-domain.example', { 'cf-access-jwt-assertion': 'x' }) });
  assert.equal(r.statusCode, 403, 'the header can be sent by anybody');
  g.flush();
  const line = hostGuardLine(store.get(HOSTGUARD_KEY) as Rec, Date.now())!;
  assert.ok(line.broken.some((b) => /through Cloudflare Access/.test(b)), line.broken.join('\n'));
  // In report mode the same is called out as a request it would refuse.
  const rep = guarded();
  await rep.app.inject({ url: '/api/settings', headers: page('home.another-domain.example', { 'cf-access-jwt-assertion': 'x' }) });
  rep.g.flush();
  assert.ok(hostGuardLine(rep.store.get(HOSTGUARD_KEY) as Rec, Date.now())!.broken.some((b) => /through Cloudflare Access/.test(b)));
});

test('counts that wait for their save are saved when the guard stops, and a stopped guard is no longer what State now reads', async () => {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const { app, store, g } = guarded(undefined, () => t);
  await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('192.168.1.20:8480'), origin: 'null' } });
  t += 1_000;
  await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page('192.168.1.20:8480'), origin: 'null' } });
  assert.ok((store.get(HOSTGUARD_KEY) as Rec).refused < 2, 'a refusal within the minute of the last save waits for its minute');
  assert.equal(guardRecordNow(() => null)?.refused, 2, 'State now reads the running guard');
  g.stop();
  assert.equal((store.get(HOSTGUARD_KEY) as Rec).refused, 2);
  assert.equal(guardRecordNow(() => null), null);
});

/** A fake Cloudflare API: the Access app exists or not; every call is noted. `failPut`: the app's update fails. */
async function protectWith(existing: Record<string, unknown> | null, failPut = false) {
  const { Cloudflare } = await import('../src/remote/cloudflare.ts');
  const real = globalThis.fetch;
  const sent: { method: string; url: string; body: Record<string, unknown> | null }[] = [];
  const logs: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    const u = String(url);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    sent.push({ method, url: u, body });
    if (failPut && method === 'PUT' && /\/access\/apps\/app1$/.test(u)) return new Response(JSON.stringify({ success: false, errors: [{ code: 12130, message: 'made-up refusal' }] }), { status: 400 });
    const result = /\/access\/apps$/.test(u) && method === 'GET' ? (existing ? [{ id: 'app1', domain: TUNNEL }] : []) : /\/access\/apps\/app1$/.test(u) && method === 'GET' ? existing : /policies$/.test(u) && method === 'GET' ? [] : { id: 'app1', domain: TUNNEL };
    return new Response(JSON.stringify({ success: true, result }), { status: 200 });
  }) as typeof fetch;
  try {
    await new Cloudflare('made-up', (m) => logs.push(m)).protect('acct', TUNNEL, 'owner@example.com');
  } finally {
    globalThis.fetch = real;
  }
  return { sent, logs };
}

test('a new Access app is made with its login cookie kept home (SameSite Lax, HttpOnly)', async () => {
  const { sent } = await protectWith(null);
  const app = sent.find((s) => s.method === 'POST' && /\/access\/apps$/.test(s.url));
  assert.equal(app?.body?.same_site_cookie_attribute, 'lax');
  assert.equal(app?.body?.http_only_cookie_attribute, true);
});

test('an Access app an older setup made keeps the owner’s own settings: only the two cookie fields change, and a refusal there does not stop the setup', async () => {
  const mine = {
    id: 'app1', uid: 'app1', aud: 'made-up-aud', created_at: '2025-01-01T00:00:00Z', updated_at: '2025-02-01T00:00:00Z',
    name: 'CineHarbor', domain: TUNNEL, self_hosted_domains: [TUNNEL, 'tv.example-family.org'], type: 'self_hosted', session_duration: '24h',
    allowed_idps: ['idp-1'], auto_redirect_to_identity: true, policies: [{ id: 'pol-1', precedence: 1, name: 'CineHarbor owner', decision: 'allow' }],
  };
  const { sent } = await protectWith(mine);
  const put = sent.find((s) => s.method === 'PUT' && /\/access\/apps\/app1$/.test(s.url));
  assert.ok(put);
  assert.equal(put.body?.same_site_cookie_attribute, 'lax');
  assert.equal(put.body?.http_only_cookie_attribute, true);
  assert.equal(put.body?.session_duration, '24h');
  assert.deepEqual(put.body?.self_hosted_domains, mine.self_hosted_domains);
  assert.deepEqual(put.body?.allowed_idps, ['idp-1']);
  assert.deepEqual(put.body?.policies, [{ id: 'pol-1', precedence: 1 }]);
  for (const k of ['id', 'uid', 'aud', 'created_at', 'updated_at']) assert.ok(!(k in (put.body ?? {})), `${k} is not sent`);
  // Already set: nothing is written.
  const set = await protectWith({ ...mine, same_site_cookie_attribute: 'lax', http_only_cookie_attribute: true });
  assert.ok(!set.sent.some((s) => s.method === 'PUT' && /\/access\/apps\/app1$/.test(s.url)));
  // Refused: logged, and the owner's policy is still written (the setup goes on).
  const failed = await protectWith(mine, true);
  assert.ok(failed.logs.some((l) => /cookie/.test(l) && /made-up refusal/.test(l)), failed.logs.join('\n'));
  assert.ok(failed.sent.some((s) => /policies/.test(s.url) && s.method === 'POST'));
});

test('the change check only reports unless switched on (0.9.416, after a black screen away from home): a change of another site is answered and counted by the shapes of both addresses', async () => {
  let t = Date.parse('2026-12-10T16:00:00Z');
  const { app, store, logs, g } = guarded({ 'remote.domain': 'example-family.org', [ORIGIN_RULE_MODE_KEY]: null }, () => t);
  store.delete(ORIGIN_RULE_MODE_KEY);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page(TUNNEL), origin: 'https://attacker.example.com', 'cf-access-jwt-assertion': 'a' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page(TUNNEL), 'sec-fetch-site': 'cross-site', 'cf-access-jwt-assertion': 'a' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: same('192.168.1.20:8480') })).statusCode, 200, 'its own page is never counted');
  g.flush();
  const rec = store.get(HOSTGUARD_KEY) as Rec;
  assert.equal(rec.refused, 0);
  assert.equal(rec.wouldOrigin?.count, 2);
  assert.equal(rec.wouldOrigin?.code, 'cross_site');
  assert.equal(rec.wouldOrigin?.host, 'tunnel');
  assert.ok(logs.some((l) => /would refuse POST \/api\/remote\/disable \(origin_mismatch; host: tunnel, origin: other \.com\); the change check only reports/.test(l)), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('attacker.example.com'), 'the shape only, never the address');
  const line = hostGuardLine(rec, t)!;
  assert.match(line.state, /the change check would have refused 2 since 2026-12-10T16:00:00/);
  assert.deepEqual(line.broken, []);
  store.set(ORIGIN_RULE_MODE_KEY, 'enforce');
  t += 10_000;
  assert.equal((await app.inject({ method: 'POST', url: '/api/remote/disable', headers: { ...page(TUNNEL), origin: 'https://attacker.example.com' } })).statusCode, 403, 'switched on for one Mac by its stored value');
});
