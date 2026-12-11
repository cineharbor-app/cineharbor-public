import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertRound, type HealthItem } from '../src/system/health.ts';

const min = 60_000;
const engines = (level: HealthItem['level']): HealthItem[] => [{ id: 'engines', level }];

test('the engines trying again ("starting") between two failures keeps the count, as before', () => {
  let r = alertRound(engines('error'), false, {}, [], 0);
  r = alertRound(engines('info'), false, r.since, r.alerted, 5 * min);
  assert.equal(r.since.engines, 0);
  r = alertRound(engines('error'), false, r.since, r.alerted, 16 * min);
  assert.equal(r.send.length, 1, 'reported after 15 minutes of trouble');
  assert.deepEqual(r.alerted, ['engines']);
});

test('engines reported as failing and then stopped on purpose: no "working again" message, and a fresh count afterwards', () => {
  let r = alertRound(engines('error'), false, { engines: 0 }, [], 16 * min);
  assert.deepEqual(r.alerted, ['engines']);
  // The owner disconnects a disk: the engines are held (health shows them as not ready).
  r = alertRound(engines('info'), true, r.since, r.alerted, 20 * min);
  assert.deepEqual(r.send, [], 'stopped on purpose is not "back to work"');
  assert.deepEqual(r.alerted, []);
  assert.equal(r.since.engines, undefined);
  // Let go, and they fail again: counted from now.
  r = alertRound(engines('error'), false, r.since, r.alerted, 60 * min);
  assert.deepEqual(r.send, []);
  assert.equal(r.since.engines, 60 * min);
});

test('an item that could not be checked this round tells nothing: neither a problem nor a recovery', () => {
  // The VPN was reported down; then the engines restart and the VPN is not looked at for a round.
  const r = alertRound([{ id: 'engines', level: 'info' }], false, { vpn: 0 }, ['vpn'], 30 * min);
  assert.deepEqual(r.send, []);
  assert.deepEqual(r.alerted, ['vpn']);
  assert.equal(r.since.vpn, 0);
});

// ---- the health alert is the VPN's only voice on Telegram (stack-v-14) ----

import { runHealthAlerts } from '../src/system/health.ts';
import { startVpnWatchdog } from '../src/stack/watchdog.ts';

function memState() {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
}

/** A calm install whose VPN is down or up as `vpn.up` says. Nothing here reaches a real engine or Telegram. */
function healthWorld(language: 'he' | 'en') {
  const vpn = { up: false };
  const settings = { language, setupComplete: true, vpn: { provider: 'nordvpn' } };
  const state = memState();
  const d = {
    stack: {
      status: async () => ({ phase: 'ready' }),
      vpnStatus: async () => ({ connected: vpn.up, country: 'Israel' }),
      engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }),
      holds: () => [],
    },
    settings: { get: () => settings },
    secrets: { get: () => ({}) },
    state,
  } as never;
  return { d, vpn, settings, state };
}

test('with the "Problems" switch off no health alert is sent, and the outage is still remembered: nothing late or twice when it goes back on', async () => {
  const w = healthWorld('he');
  const sent: string[] = [];
  let problems = false;
  await runHealthAlerts(w.d, (t) => sent.push(t), () => problems, 0);
  await runHealthAlerts(w.d, (t) => sent.push(t), () => problems, 15 * min);
  assert.equal(sent.length, 0, 'switched off: no message');
  assert.deepEqual(w.state.get('health.alerted'), ['vpn'], 'the round still remembers what it would have told');
  assert.deepEqual(w.state.get('health.badSince'), { vpn: 0 });
  // Switched back on while the outage goes on: the "down" it did not send is not sent late.
  problems = true;
  await runHealthAlerts(w.d, (t) => sent.push(t), () => problems, 20 * min);
  assert.equal(sent.length, 0, 'not sent late');
  // The VPN comes back: one "back", as for a told outage.
  w.vpn.up = true;
  await runHealthAlerts(w.d, (t) => sent.push(t), () => problems, 25 * min);
  assert.deepEqual(sent, ['✅ ה-VPN חזר.']);
  await runHealthAlerts(w.d, (t) => sent.push(t), () => problems, 30 * min);
  assert.equal(sent.length, 1, 'and never twice');
});

test('one VPN outage sends one "down" after a quarter of an hour and one "back": the VPN watchdog tells nobody', async () => {
  // The watchdog, handed the options Core used to give it, over an outage of four rounds.
  let calls = 0;
  const applied: unknown[] = [];
  const stack = {
    status: async () => ({ phase: 'ready' }),
    vpnStatus: async () => ({ connected: ++calls > 4 }),
    engines: () => ({ qbit: { transferInfo: async () => ({ connection_status: 'connected', dht_nodes: 50 }) } }),
    apply: (o: unknown) => void applied.push(o),
    restartService: async () => {},
  } as never;
  const settings = { get: () => ({ setupComplete: true, vpn: { provider: 'nordvpn' } }) } as never;
  const sent: string[] = [];
  const oldOptions = { intervalMs: 5, onChange: (up: boolean) => void sent.push(up ? 'watchdog: back' : 'watchdog: down') };
  const stop = startVpnWatchdog(stack, settings, oldOptions);
  for (let i = 0; i < 400 && calls < 7; i++) await new Promise((r) => setTimeout(r, 5));
  stop();
  assert.ok(calls >= 7, 'the watchdog ran through the outage and after it');
  assert.deepEqual(applied, [{ newVpnServer: true }], 'it still asks for another server after three failed checks');
  // The health alert over the same outage, a round every 5 minutes.
  let r = { since: {} as Record<string, number>, alerted: [] as string[], send: [] as string[] };
  for (let t = 0; t <= 20; t += 5) {
    r = alertRound([{ id: 'vpn', level: 'error' }], false, r.since, r.alerted, t * min);
    sent.push(...r.send);
  }
  r = alertRound([{ id: 'vpn', level: 'ok' }], false, r.since, r.alerted, 25 * min);
  sent.push(...r.send);
  assert.deepEqual(sent, ['⚠️ ה-VPN מנותק כבר רבע שעה — ההורדות עצרו.', '✅ ה-VPN חזר.']);
});

test("Home's engines line carries the library disk's case when the start waits for one, so it points to the card instead of advising a restart", async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  assert.deepEqual(enginesItem({ phase: 'error', error: 'library_disk_changed: Library' }), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_changed' } });
  assert.deepEqual(enginesItem({ phase: 'error', error: 'library_disk_unknown: Library' }), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_unknown' } });
  assert.deepEqual(enginesItem({ phase: 'error', error: 'vpn_connect_failed' }), { id: 'engines', level: 'error', params: { phase: 'error' } });
  assert.deepEqual(enginesItem({ phase: 'starting', error: null }), { id: 'engines', level: 'info', params: { phase: 'starting' } });
  assert.deepEqual(enginesItem({ phase: 'ready' }), { id: 'engines', level: 'ok' });
});

test("Home's engines line says when the start waits for the owner to say which disk is the library disk", async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  assert.deepEqual(enginesItem({ phase: 'error', error: 'library_disk_unknown: Library', diskUnnoted: true }), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_unnoted' } });
  assert.deepEqual(enginesItem({ phase: 'error', error: 'library_disk_unknown: Library', diskUnnoted: false }), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_unknown' } });
});

test("Home's engines line names the library disk that is not connected, so Home can say which one", async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  assert.deepEqual(enginesItem({ phase: 'error', error: 'library_disk_missing: Library, Fast SSD' }), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_missing', name: 'Library, Fast SSD' } });
});

test('a VPN state that is not known (docker said nothing) is no failure: the watchdog asks for no new server, and Home says "not known", not "down" (1 December 2026)', async () => {
  let calls = 0;
  const applied: unknown[] = [];
  const stack = {
    status: async () => ({ phase: 'ready' }),
    vpnStatus: async () => (calls++, { connected: false, notKnown: true }),
    engines: () => ({ qbit: { transferInfo: async () => ({ connection_status: 'connected', dht_nodes: 50 }) } }),
    apply: (o: unknown) => void applied.push(o),
    restartService: async () => {},
  } as never;
  const settings = { get: () => ({ setupComplete: true, vpn: { provider: 'nordvpn' } }) } as never;
  const stop = startVpnWatchdog(stack, settings, { intervalMs: 5 });
  for (let i = 0; i < 400 && calls < 6; i++) await new Promise((r) => setTimeout(r, 5));
  stop();
  assert.ok(calls >= 6);
  assert.deepEqual(applied, []);
  const { buildHealth } = await import('../src/system/health.ts');
  const w = healthWorld('en');
  (w.d as unknown as { stack: { vpnStatus: () => Promise<unknown> } }).stack.vpnStatus = async () => ({ connected: false, notKnown: true });
  const items = (await buildHealth(w.d, 0)) as { id: string; level: string }[];
  assert.ok(!items.some((x) => x.id === 'vpn' && x.level === 'error'), JSON.stringify(items));
  assert.ok(items.some((x) => x.id === 'notKnown'), JSON.stringify(items));
});
