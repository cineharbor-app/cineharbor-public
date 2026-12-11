import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertRound, buildHealth, forgetHealth, runHealthAlerts, telegramProblems } from '../src/system/health.ts';
import { SilentEngines } from '../src/engines/quick.ts';
import type { HostSaid } from '../src/system/hostsilent.ts';

// "The engines' host does not answer" on Home's health card and in the Telegram alerts (system/hostsilent.ts keeps
// the fact; here it is only said).

const min = 60_000;
const T0 = Date.UTC(2026, 10, 16, 2, 0, 0);

/** A calm install with a made-up fact, and a count of what the check asked the engines. */
function world(language: 'he' | 'en' = 'en') {
  const host = { said: { state: 'answers' } as HostSaid };
  const asked: string[] = [];
  const holds: string[] = [];
  const mem = new Map<string, unknown>();
  const settings = { language, setupComplete: true, vpn: { provider: 'nordvpn' } };
  const d = {
    stack: {
      status: async () => (asked.push('docker'), { phase: 'ready', containers: [{ service: 'qbittorrent', state: 'running' }] }),
      vpnStatus: async () => (asked.push('vpn'), { connected: true, country: 'Israel' }),
      engines: () => ({ qbit: { torrents: async () => (asked.push('downloads'), []) }, prowlarr: { get: async () => (asked.push('search'), []) } }),
      holds: () => holds,
    },
    settings: { get: () => settings },
    secrets: { get: () => ({}) },
    state: { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) },
    host: { said: () => host.said },
    uptimeS: () => 3600,
    network: { look: () => null },
  };
  return { d: d as never, host, asked, holds, mem, settings };
}
const silent = (since = T0): HostSaid => ({ state: 'silent', since });

test("while the engines' host does not answer the engines' line says so, as one warning, in place of the engines' other lines", async () => {
  for (const page of [false, true]) {
    forgetHealth();
    const w = world();
    w.host.said = silent();
    const items = await buildHealth({ ...(w.d as object), ...(page ? { page: new SilentEngines() } : {}) } as never, 0);
    assert.deepEqual(items.filter((i) => i.id === 'engines'), [{ id: 'engines', level: 'warn', params: { host: 'silent' } }]);
    assert.deepEqual(items.map((i) => i.id), ['engines', 'notKnown'], 'the VPN and the downloads are "not known", the quiet note, not warnings of their own');
    assert.equal(telegramProblems(items).length, 1);
    assert.deepEqual(w.asked, [], 'and nothing is asked of a host that does not answer');
  }
});

test("the host answers, or nothing is said of it: the check is as it always was", async () => {
  for (const said of [{ state: 'answers' }, { state: 'unsaid' }] as HostSaid[]) {
    forgetHealth();
    const w = world();
    w.host.said = said;
    const items = await buildHealth(w.d, 0);
    assert.deepEqual(items.map((i) => `${i.id} ${i.level}`), ['engines ok', 'vpn ok', 'port info']);
  }
});

test('the kept answer of the check is not given while the host does not answer, and the silence is not kept as the answer', async () => {
  forgetHealth();
  const w = world();
  assert.equal((await buildHealth(w.d)).some((i) => i.id === 'vpn'), true);
  w.host.said = silent();
  assert.deepEqual((await buildHealth(w.d)).map((i) => i.id), ['engines', 'notKnown'], 'said at once, not a minute later');
  w.host.said = { state: 'answers' };
  assert.equal((await buildHealth(w.d)).some((i) => i.id === 'vpn'), true, 'and gone at once');
});

test("a page in the first two minutes after Core starts is not given the new line (a page of the version before would print it wrong): only the quiet note", async () => {
  forgetHealth();
  const w = world();
  w.host.said = silent();
  const items = await buildHealth({ ...(w.d as object), page: new SilentEngines(), uptimeS: () => 60 } as never, 0);
  assert.deepEqual(items.map((i) => i.id), ['notKnown']);
  assert.deepEqual(w.asked, []);
});

test('Telegram: one alert after 10 minutes of it, and one "answers again"; no alert of the engines or of the VPN beside it', async () => {
  for (const lang of ['en', 'he'] as const) {
    forgetHealth();
    const w = world(lang);
    const sent: string[] = [];
    const round = (at: number) => runHealthAlerts(w.d, (t) => sent.push(t), () => true, T0 + at * min);
    await round(-3);
    w.host.said = silent();
    await round(2);
    await round(7);
    assert.deepEqual(sent, [], 'seven minutes: not yet');
    await round(12);
    assert.deepEqual(sent, [lang === 'en' ? "⚠️ The engines' host on the Mac has not answered for 10 minutes." : '⚠️ סביבת המנועים ב-Mac לא עונה כבר 10 דקות.']);
    for (const at of [17, 22, 27, 32, 62]) await round(at);
    assert.equal(sent.length, 1, 'told once, and nothing about the engines or the VPN, of which nothing is known');
    w.host.said = { state: 'answers' };
    await round(67);
    await round(72);
    assert.deepEqual(sent.slice(1), [lang === 'en' ? "✅ The engines' host answers again." : '✅ סביבת המנועים עונה שוב.']);
  }
});

test('the 10 minutes count from when the host stopped answering, also when the alerts first hear of it later (a restart of Core in the middle)', async () => {
  forgetHealth();
  const w = world();
  const sent: string[] = [];
  w.host.said = silent(T0);
  await runHealthAlerts(w.d, (t) => sent.push(t), () => true, T0 + 11 * min);
  assert.equal(sent.length, 1);
  // Core restarts: what was told is stored, nothing is seen of the host yet. Neither a second alert nor "answers again".
  w.host.said = { state: 'unsaid' };
  await runHealthAlerts(w.d, (t) => sent.push(t), () => true, T0 + 13 * min);
  w.host.said = silent(T0);
  await runHealthAlerts(w.d, (t) => sent.push(t), () => true, T0 + 18 * min);
  assert.equal(sent.length, 1);
  assert.deepEqual(w.mem.get('health.alerted'), ['host']);
});

test('engines stopped on purpose after the alert: no "answers again", and a later silence is counted and told anew', () => {
  let r = alertRound([], false, {}, [], T0 + 11 * min, 'en', [], silent());
  assert.equal(r.send.length, 1);
  r = alertRound([], true, r.since, r.alerted, T0 + 15 * min, 'en', [], { state: 'unsaid' });
  assert.deepEqual([r.send, r.alerted, r.since], [[], [], {}]);
  r = alertRound([], false, r.since, r.alerted, T0 + 60 * min, 'en', [], silent(T0 + 49 * min));
  assert.equal(r.send.length, 1);
});

test("the engines' line that says the host is silent neither starts nor ends the engines' own alert", () => {
  const hostLine = [{ id: 'engines', level: 'warn' as const, params: { host: 'silent' } }];
  let r = alertRound(hostLine, false, {}, [], T0, 'en', [], silent());
  assert.equal(r.since.engines, undefined);
  // The engines were told as failing before the host went silent: no "running again" from a host that says nothing.
  r = alertRound(hostLine, false, { engines: T0 - 60 * min }, ['engines'], T0, 'en', [], silent());
  assert.deepEqual(r.alerted, ['engines']);
  assert.deepEqual(r.send, []);
});

test("the host-silent line says whether CineHarbor restarts it by itself, and why not, as Core's restart watch says; a restart that brought it back is its own line", async () => {
  for (const restart of ['soon', 'cooldown', 'disk_away']) {
    forgetHealth();
    const w = world();
    w.host.said = silent();
    const items = await buildHealth({ ...(w.d as object), restart } as never, 0);
    assert.deepEqual(items.find((i) => i.id === 'engines'), { id: 'engines', level: 'warn', params: { host: 'silent', restart } });
  }
  forgetHealth();
  const w = world();
  w.mem.set('host.restart', [{ at: Date.now() - 10 * min, silentSince: Date.now() - 16 * min, phase: 'done', steps: [], outcome: 'engines_late', endedAt: Date.now() - 5 * min }]);
  const items = await buildHealth(w.d, 0);
  assert.deepEqual(items.find((i) => i.id === 'hostRestart')?.params?.state, 'late');
});
