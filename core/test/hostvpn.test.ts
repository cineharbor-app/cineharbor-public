import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostVpnWatch, askHostVpn, parseNcList } from '../src/system/hostvpn.ts';

// Nov 21: `scutil --nc list` hung on the owner's Mac until its 5 s limit, and every VPN status (the badge, Settings,
// Home) waited 5.2 s on it.

test("the VPN status does not wait on the Mac's VPN list when it hangs, and keeps its last answer", async () => {
  let t = 0;
  let calls = 0;
  let answer: (v: boolean | null) => void = () => {};
  const w = new HostVpnWatch(
    () => {
      calls++;
      return new Promise((r) => (answer = r));
    },
    () => t,
    60_000,
    () => true,
  );
  // The first look hangs: the answer comes at once, the "not on" default.
  assert.equal(w.get(), false);
  assert.equal(calls, 1);
  // Asked again while the look hangs: no second program.
  t = 120_000;
  assert.equal(w.get(), false);
  assert.equal(calls, 1);
  answer(true);
  await w.settled();
  assert.equal(w.get(), true, 'the answer that came is kept');
  assert.equal(calls, 2, 'a minute had passed since the last look: one more in the background');
  // That look fails (a hang cut at its limit): it told nothing, the last answer stays.
  answer(null);
  await w.settled();
  assert.equal(w.get(), true);
  assert.equal(w.state().failedInARow, 1);
});

test("the Mac's VPN list is asked at most once a minute", async () => {
  let t = 0;
  let calls = 0;
  const w = new HostVpnWatch(async () => (calls++, false), () => t, 60_000, () => true);
  w.get();
  await w.settled();
  for (const at of [1_000, 30_000, 59_999]) {
    t = at;
    w.get();
    await w.settled();
  }
  assert.equal(calls, 1);
  t = 60_000;
  w.get();
  await w.settled();
  assert.equal(calls, 2);
});

test('off a Mac, nothing is asked and the answer is "not on"', () => {
  let calls = 0;
  const w = new HostVpnWatch(async () => (calls++, true), () => 0, 60_000, () => false);
  assert.equal(w.get(), false);
  assert.equal(calls, 0);
});

test("the real look runs a program within its limit: a list that says Connected, a program that hangs, one that is missing", async () => {
  const say = (s: string) => ['-e', `process.stdout.write(${JSON.stringify(s)})`];
  assert.equal(await askHostVpn(process.execPath, say('* (Connected)  ABC VPN (com.x) "Alder" [VPN/x]\n')), true);
  assert.equal(await askHostVpn(process.execPath, say('* (Disconnected)  ABC VPN (com.x) "Alder" [VPN/x]\n')), false);
  const t0 = Date.now();
  // A fraction of a millisecond as the limit: Node refuses a timeout that is not a whole number, so the look rounds it.
  assert.equal(await askHostVpn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], 300.5), null);
  assert.ok(Date.now() - t0 < 5_000, 'a hang is cut at its limit');
  assert.equal(await askHostVpn('/nonexistent/scutil'), null);
  assert.equal(parseNcList(''), false);
});

// 4 December 2026, the owner's Mac: Tailscale, installed to reach a server of the owner's own, is listed as a connected
// VPN, and Home said "The Mac itself is on a VPN" although the internet still went out through the Mac's own network.
test('a VPN that carries only its own network (Tailscale without an exit node) is not "the Mac is on a VPN"; one that carries the internet still is', async () => {
  const { lookHostVpn } = await import('../src/system/hostvpn.ts');
  const conn = async () => true;
  const off = await lookHostVpn(conn, async () => 'en0');
  assert.equal(off?.on, false);
  assert.match(off!.why, /en0/);
  assert.equal((await lookHostVpn(conn, async () => 'utun4'))?.on, true);
  assert.equal((await lookHostVpn(conn, async () => 'ipsec0'))?.on, true);
  // The way out could not be read: the connected VPN is still told (as before).
  assert.equal((await lookHostVpn(conn, async () => null))?.on, true);
  // No VPN connected: the way out is not asked.
  let asked = 0;
  assert.equal((await lookHostVpn(async () => false, async () => (asked++, 'utun4')))?.on, false);
  assert.equal(asked, 0);
  // The list did not answer: nothing told.
  assert.equal(await lookHostVpn(async () => null, async () => 'en0'), null);
});

test("the way out is read from the Mac's route program within its limit", async () => {
  const { askRouteInterface } = await import('../src/system/hostvpn.ts');
  const say = (s: string) => ['-e', `process.stdout.write(${JSON.stringify(s)})`];
  assert.equal(await askRouteInterface(process.execPath, say('   route to: 1.1.1.1\ndestination: default\n       mask: default\n    gateway: 192.0.2.1\n  interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING>\n')), 'en0');
  assert.equal(await askRouteInterface(process.execPath, say('route: writing to routing socket: not in table\n')), null);
  assert.equal(await askRouteInterface('/nonexistent/route'), null);
});

test('the watch keeps why it answered, for the report', async () => {
  const w = new HostVpnWatch(async () => ({ on: false, why: 'a VPN is connected but the internet goes out through en0' }), () => 0, 60_000, () => true);
  w.get();
  await w.settled();
  assert.equal(w.get(), false);
  assert.match(w.state().why ?? '', /en0/);
});
