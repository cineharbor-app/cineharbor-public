import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MacNetwork, networkItem, networkLines, parseIfconfig, portKind, type NetworkReading } from '../src/system/macnetwork.ts';
import type { Run } from '../src/system/hostreport.ts';

// How the Mac is connected, from made-up answers of the Mac's three tools. Made-up addresses are put together here
// so that no file of the repository holds text that looks like one.
const ip = (...n: number[]) => n.join('.');
const hw = (...n: number[]) => n.map((x) => x.toString(16).padStart(2, '0')).join(':');
const ROUTER = ip(192, 168, 1, 1);

const route = (device: string) => `   route to: default\ndestination: default\n       mask: default\n    gateway: ${ROUTER}\n  interface: ${device}\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n`;
const ports = (...list: [string, string][]) => `\n${list.map(([port, device], i) => `Hardware Port: ${port}\nDevice: ${device}\nEthernet Address: ${hw(160, 17, 34, 51, 68, i)}\n`).join('\n')}\nVLAN Configurations\n===================\n`;
const ifconfig = (device: string, media: string, status: string, n = 5) =>
  `${device}: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500\n\toptions=6460<TSO4,TSO6,CHANNEL_IO>\n\tether ${hw(160, 17, 34, 51, 68, n)}\n\tinet ${ip(192, 168, 1, n)} netmask 0xffffff00 broadcast ${ip(192, 168, 1, 255)}\n\tmedia: ${media}\n\tstatus: ${status}\n`;

const GIGABIT = 'autoselect (1000baseT <full-duplex,flow-control>)';
/** A Mac whose tools answer this; `asked` counts the questions. */
function mac(o: { via: string; ports: [string, string][]; ifaces: Record<string, string>; fail?: string }) {
  const asked: string[] = [];
  const run: Run = async (cmd, args, limitMs) => {
    asked.push(`${cmd} ${args.join(' ')}`);
    assert.equal(limitMs, 5000, 'each question has five seconds');
    if (cmd === o.fail || `${cmd} ${args.join(' ')}` === o.fail) throw new Error('made-up failure');
    if (cmd === 'route') return route(o.via);
    if (cmd === 'networksetup') return ports(...o.ports);
    if (cmd === 'ifconfig' && o.ifaces[args[0]]) return o.ifaces[args[0]];
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  const net = new MacNetwork();
  const priv = net as unknown as { run: Run; platform: string; now: () => number };
  priv.run = run;
  priv.platform = 'darwin';
  return { net, asked, priv };
}
const BOTH: [string, string][] = [['Ethernet', 'en0'], ['Wi-Fi', 'en1'], ['Thunderbolt Bridge', 'bridge0'], ['Bluetooth PAN', 'en7']];
const item = async (o: Parameters<typeof mac>[0]) => {
  const r = await mac(o).net.read();
  return r ? networkItem(r) : null;
};

test('a cable is plugged in and working, and the traffic leaves by Wi-Fi: a warning', async () => {
  assert.deepEqual(await item({ via: 'en1', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'active') } }), { id: 'network', level: 'warn', params: { state: 'wifiUsed' } });
});

test('the traffic leaves by a cable that works at 100 or 10: a warning with the speed', async () => {
  assert.deepEqual(await item({ via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', 'autoselect (100baseTX <full-duplex>)', 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') } }), { id: 'network', level: 'warn', params: { state: 'slowCable', speed: 100 } });
  assert.deepEqual(await item({ via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', '10baseT/UTP <half-duplex>', 'active'), en1: ifconfig('en1', 'autoselect', 'active') } }), { id: 'network', level: 'warn', params: { state: 'slowCable', speed: 10 } });
});

test('only Wi-Fi works (no cable, or a cable plugged in that is inactive): one calm line, not a problem', async () => {
  assert.deepEqual(await item({ via: 'en1', ports: [['Wi-Fi', 'en1']], ifaces: { en1: ifconfig('en1', 'autoselect', 'active') } }), { id: 'network', level: 'info', params: { state: 'wifiOnly' } });
  assert.deepEqual(await item({ via: 'en1', ports: BOTH, ifaces: { en0: ifconfig('en0', 'autoselect', 'inactive'), en1: ifconfig('en1', 'autoselect', 'active') } }), { id: 'network', level: 'info', params: { state: 'wifiOnly' } });
});

test('the traffic leaves by a cable at 1000 or more: all is well, also with Wi-Fi on beside it', async () => {
  assert.deepEqual(await item({ via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') } }), { id: 'network', level: 'ok', params: { state: 'cable', speed: 1000 } });
  assert.deepEqual(await item({ via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', '2500Base-T <full-duplex>', 'active'), en1: ifconfig('en1', 'autoselect', 'active') } }), { id: 'network', level: 'ok', params: { state: 'cable', speed: 2500 } });
});

test('two cables: the one the traffic leaves by is the one judged', async () => {
  const two: [string, string][] = [['Ethernet', 'en0'], ['USB 10/100/1000 LAN', 'en5'], ['Wi-Fi', 'en1']];
  const ifaces = { en0: ifconfig('en0', GIGABIT, 'active'), en5: ifconfig('en5', 'autoselect (100baseTX <full-duplex>)', 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') };
  assert.deepEqual(await item({ via: 'en0', ports: two, ifaces }), { id: 'network', level: 'ok', params: { state: 'cable', speed: 1000 } });
  assert.deepEqual(await item({ via: 'en5', ports: two, ifaces }), { id: 'network', level: 'warn', params: { state: 'slowCable', speed: 100 } });
  // Wi-Fi in use beside two working cables is the first warning all the same.
  assert.deepEqual(await item({ via: 'en1', ports: two, ifaces: { ...ifaces, en1: ifconfig('en1', 'autoselect', 'active') } }), { id: 'network', level: 'warn', params: { state: 'wifiUsed' } });
});

test('a tool that fails tells nothing: no item at all, whichever of the three it is', async () => {
  const o = { via: 'en1', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'active') } };
  for (const fail of ['route', 'networksetup', 'ifconfig en0', 'ifconfig en1']) assert.equal(await item({ ...o, fail }), null, fail);
  // An answer without the line asked for, traffic that leaves by something that is neither (the Mac's own VPN), a
  // cable in use whose speed is not said: nothing can be told either.
  assert.equal(await item({ ...o, ifaces: { ...o.ifaces, en0: 'en0: flags=8863<UP> mtu 1500\n' } }), null);
  assert.equal(await item({ ...o, via: 'utun4' }), null);
  assert.equal(await item({ ...o, via: 'en0', ifaces: { ...o.ifaces, en0: ifconfig('en0', 'autoselect', 'active') } }), null);
});

test('not a Mac: nothing is asked and nothing is said', async () => {
  const m = mac({ via: 'en0', ports: BOTH, ifaces: {} });
  m.priv.platform = 'linux';
  assert.equal(await m.net.read(), null);
  assert.equal(m.net.look(), null);
  assert.deepEqual(m.asked, []);
});

test('the kinds of the hardware ports, and the speed of a cable from its media line', () => {
  assert.equal(portKind('Wi-Fi'), 'wifi');
  assert.equal(portKind('AirPort'), 'wifi');
  for (const p of ['Ethernet', 'Thunderbolt Ethernet Slot 1', 'USB 10/100/1000 LAN', 'Ethernet Adapter (en4)', 'USB LAN']) assert.equal(portKind(p), 'cable', p);
  for (const p of ['Thunderbolt Bridge', 'Bluetooth PAN', 'Thunderbolt 1', 'iPhone USB']) assert.equal(portKind(p), null, p);
  const speed = (media: string) => parseIfconfig(ifconfig('en0', media, 'active'))?.speed;
  assert.equal(speed('autoselect (1000baseT <full-duplex,flow-control,energy-efficient-ethernet>)'), 1000);
  assert.equal(speed('autoselect (100baseTX <full-duplex>)'), 100);
  assert.equal(speed('10baseT/UTP <half-duplex>'), 10);
  assert.equal(speed('2500Base-T <full-duplex>'), 2500);
  assert.equal(speed('autoselect (10Gbase-T <full-duplex>)'), 10000);
  assert.equal(speed('autoselect'), null);
  assert.equal(parseIfconfig(ifconfig('en0', 'autoselect', 'inactive'))?.active, false);
  assert.equal(parseIfconfig('en0: flags=8863<UP> mtu 1500\n'), null);
});

test('the reading is asked once in five minutes and kept in memory; a look never waits; a failed asking forgets it', async () => {
  const o = { via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') } };
  const m = mac(o);
  let now = 1_000_000;
  m.priv.now = () => now;
  // The first look has nothing yet and starts the asking; it does not wait for it.
  assert.equal(m.net.look(), null);
  await m.net.settled();
  assert.equal(m.asked.length, 4, 'route, the ports, and one question per Wi-Fi or cable device (never the bridge or Bluetooth)');
  assert.equal(m.net.look()?.via, 'en0');
  now += 4 * 60_000;
  assert.equal(m.net.look()?.via, 'en0');
  await m.net.settled();
  assert.equal(m.asked.length, 4, 'not asked again inside five minutes');
  now += 2 * 60_000;
  // Two looks side by side start one asking.
  m.net.look();
  m.net.look();
  await m.net.settled();
  assert.equal(m.asked.length, 8);
  // The tools stop answering: what was known is forgotten, not shown for ever.
  o.ifaces = {} as never;
  now += 6 * 60_000;
  m.net.look();
  await m.net.settled();
  assert.equal(m.net.look(), null);
  // The router's address is kept through the failed asking: the watch goes on looking at the router it knew.
  assert.equal(m.net.router(), ROUTER);
});

test("the report's lines: each working connection's kind, whether the traffic leaves by it, a cable's speed, and never an address", async () => {
  const m = mac({ via: 'en1', ports: BOTH, ifaces: { en0: ifconfig('en0', 'autoselect (100baseTX <full-duplex>)', 'active'), en1: ifconfig('en1', 'autoselect', 'active') } });
  const r = (await m.net.read()) as NetworkReading;
  const lines = networkLines(r);
  assert.deepEqual(lines, ['cable (en0): working · 100 Mbps · the Mac\'s traffic does not leave by it', "Wi-Fi (en1): working · the Mac's traffic leaves by it"]);
  assert.equal(m.net.router(), ROUTER, 'kept for the watch');
  // Nothing of the reading that can be printed or sent holds an address, a hardware address or a name.
  const all = JSON.stringify([r, networkItem(r), lines]);
  assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(all) && !/[0-9a-f]{2}(:[0-9a-f]{2}){5}/i.test(all), all);
  assert.deepEqual(networkLines(null), ['not known: the Mac did not answer how it is connected (or this is not a Mac)']);
  // A cable that is plugged in but not working is not listed as working.
  const off = (await mac({ via: 'en1', ports: BOTH, ifaces: { en0: ifconfig('en0', 'autoselect', 'inactive'), en1: ifconfig('en1', 'autoselect', 'active') } }).net.read()) as NetworkReading;
  assert.deepEqual(networkLines(off), ['cable (en0): not working (nothing plugged in, or the other side is off)', "Wi-Fi (en1): working · the Mac's traffic leaves by it"]);
});

test("the words of the health card's network lines are the owner's, in both languages", () => {
  const he = fs.readFileSync(new URL('../../web/src/i18n/he.ts', import.meta.url), 'utf8');
  const en = fs.readFileSync(new URL('../../web/src/i18n/en.ts', import.meta.url), 'utf8');
  for (const s of [
    "The Mac is connected by cable and by Wi-Fi, and it is using the Wi-Fi. Heavy films and downloads together can choke it. Switch the Mac's Wi-Fi off, or put the cable first in the Mac's network settings.",
    "The Mac's network cable works at {{speed}} Mbps only. A 4K film needs more: check the cable and the socket it is plugged into.",
    'The Mac is on Wi-Fi. A network cable is steadier for heavy films.',
    'The Mac is on a network cable ({{speed}} Mbps)',
  ])
    assert.ok(en.includes(s) || en.includes(s.replace(/'/g, "\\'")), s);
  for (const s of [
    'ה-Mac מחובר גם בכבל וגם ב-Wi-Fi, והוא משתמש ב-Wi-Fi. סרטים כבדים והורדות ביחד עלולים לחנוק אותו. כבה את ה-Wi-Fi ב-Mac, או שים את הכבל ראשון בהגדרות הרשת של ה-Mac.',
    'כבל הרשת של ה-Mac עובד רק ב-{{speed}} מגה-ביט. סרט 4K צריך יותר: בדוק את הכבל ואת השקע שהוא מחובר אליו.',
    'ה-Mac מחובר ב-Wi-Fi. כבל רשת יציב יותר לסרטים כבדים.',
    'ה-Mac מחובר בכבל רשת ({{speed}} מגה-ביט)',
  ])
    assert.ok(he.includes(s), s);
});

test("Home's health carries the network line from what is in memory, says nothing without a reading, and no Telegram message is ever made of it", async () => {
  const { buildHealth, alertRound } = await import('../src/system/health.ts');
  const parts = {
    stack: { status: async () => ({ phase: 'starting', error: null, containers: [] }), holds: () => [] } as never,
    settings: { get: () => ({ vpn: { provider: 'nordvpn' }, libraryRoot: null }) } as never,
    secrets: { get: () => ({}) } as never,
    state: { get: () => undefined, set: () => {} } as never,
  };
  const reading: NetworkReading = { via: 'en1', ifaces: [{ device: 'en0', kind: 'cable', active: true, onNetwork: true, speed: 1000 }, { device: 'en1', kind: 'wifi', active: true, onNetwork: true, speed: null }] };
  const up = { uptimeS: () => 600 };
  const items = await buildHealth({ ...parts, ...up, network: { look: () => reading } }, 0);
  assert.deepEqual(items.find((i) => i.id === 'network'), { id: 'network', level: 'warn', params: { state: 'wifiUsed' } });
  assert.equal((await buildHealth({ ...parts, ...up, network: { look: () => null } }, 0)).find((i) => i.id === 'network'), undefined);
  // The first two minutes after Core starts the item is left out: a page of the version before, still open while the
  // update installs, would print its raw name.
  assert.equal((await buildHealth({ ...parts, uptimeS: () => 90, network: { look: () => reading } }, 0)).find((i) => i.id === 'network'), undefined);
  assert.ok((await buildHealth({ ...parts, uptimeS: () => 121, network: { look: () => reading } }, 0)).some((i) => i.id === 'network'));
  // The warning stands for an hour: still nothing to send.
  const round = alertRound(items, false, {}, [], Date.now() + 3_600_000);
  assert.deepEqual(round.send, []);
  assert.equal(round.since.network, undefined);
});

test('a cable that works but has no place on the home network (no address, or one it gave itself) is not "connected by cable"', async () => {
  // A cable to a disk box, or to a switch with no router: "switch the Wi-Fi off" would cut the Mac off.
  const selfGiven = ifconfig('en0', GIGABIT, 'active').replace(/inet \S+/, `inet ${ip(169, 254, 20, 7)}`);
  const noAddress = ifconfig('en0', GIGABIT, 'active').replace(/\tinet [^\n]*\n/, '');
  assert.ok(!/\binet\b/.test(noAddress));
  for (const en0 of [selfGiven, noAddress]) {
    const m = mac({ via: 'en1', ports: BOTH, ifaces: { en0, en1: ifconfig('en1', 'autoselect', 'active') } });
    const r = (await m.net.read()) as NetworkReading;
    assert.deepEqual(networkItem(r), { id: 'network', level: 'info', params: { state: 'wifiOnly' } });
    // Only the yes or no is kept, and the report says it in words.
    assert.deepEqual(r.ifaces[0], { device: 'en0', kind: 'cable', active: true, onNetwork: false, speed: 1000 });
    assert.match(networkLines(r)[0], /^cable \(en0\): working · 1000 Mbps · no place on a network/);
    assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(JSON.stringify([r, networkLines(r)])));
  }
  // An IPv6 address alone is not a place on the home network either; a real address beside a self-given one is.
  const both = ifconfig('en0', GIGABIT, 'active').replace(/(\tinet [^\n]*\n)/, `\tinet6 fe80::1%en0 prefixlen 64 scopeid 0x4\n\tinet ${ip(169, 254, 20, 7)} netmask 0xffff0000\n$1`);
  assert.equal(parseIfconfig(both)?.onNetwork, true);
  assert.equal(parseIfconfig(noAddress.replace('\tmedia', '\tinet6 fe80::1%en0 prefixlen 64\n\tmedia'))?.onNetwork, false);
});

test('while the card shows a warning, and after an asking that failed, the Mac is asked again after one minute, not five', async () => {
  const o = { via: 'en1', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'active') } as Record<string, string> };
  const m = mac(o);
  let now = 1_000_000;
  m.priv.now = () => now;
  m.net.look();
  await m.net.settled();
  assert.equal(networkItem(m.net.look()!)?.level, 'warn');
  // The owner switches the Wi-Fi off: the next look a minute later asks again, and the one after it shows all is well.
  o.via = 'en0';
  o.ifaces.en1 = ifconfig('en1', 'autoselect', 'inactive');
  now += 50_000;
  m.net.look();
  await m.net.settled();
  assert.equal(m.asked.length, 4, 'not before a minute has passed');
  now += 15_000;
  m.net.look();
  await m.net.settled();
  assert.equal(m.asked.length, 8);
  assert.equal(networkItem(m.net.look()!)?.level, 'ok');
  // All is well: back to once in five minutes.
  now += 4 * 60_000;
  m.net.look();
  await m.net.settled();
  assert.equal(m.asked.length, 8);
  // An asking that fails (a tool slow under load): asked again after a minute.
  now += 61_000;
  const kept = o.ifaces;
  o.ifaces = {};
  m.net.look();
  await m.net.settled();
  assert.equal(m.net.look(), null);
  const after = m.asked.length;
  o.ifaces = kept;
  now += 61_000;
  m.net.look();
  await m.net.settled();
  assert.ok(m.asked.length > after, 'asked again a minute after the failure');
  assert.equal(networkItem(m.net.look()!)?.level, 'ok');
});

test('two askings side by side are one asking', async () => {
  const m = mac({ via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') } });
  const [a, b] = await Promise.all([m.net.read(), m.net.read()]);
  assert.equal(m.asked.length, 4, m.asked.join(' | '));
  assert.equal(a, b);
});

test('a tool that never ends does not leave the asking out for ever: it ends at its limit, nothing is said, and the next look asks again', async () => {
  const m = mac({ via: 'en0', ports: BOTH, ifaces: { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') } });
  const answers = m.priv.run;
  let hang = true;
  m.priv.run = (cmd, args, limitMs) => (hang && cmd === 'networksetup' ? new Promise<string>(() => {}) : answers(cmd, args, limitMs));
  (m.priv as unknown as { limitMs: number }).limitMs = 30;
  let now = 1_000_000;
  m.priv.now = () => now;
  const t0 = Date.now();
  assert.equal(await m.net.read(), null);
  assert.ok(Date.now() - t0 < 3000, 'the asking ended at its own limit');
  hang = false;
  now += 61_000;
  m.net.look();
  await m.net.settled();
  assert.equal(m.net.look()?.via, 'en0');
});

test("the router's address is kept for the watch only when the default route names an address and leaves by Wi-Fi or a cable", async () => {
  const ifaces = { en0: ifconfig('en0', GIGABIT, 'active'), en1: ifconfig('en1', 'autoselect', 'inactive') };
  const withRoute = async (text: string) => {
    const m = mac({ via: 'en0', ports: BOTH, ifaces });
    const answers = m.priv.run;
    m.priv.run = async (cmd, args, limitMs) => (cmd === 'route' ? text : answers(cmd, args, limitMs));
    await m.net.read();
    return m.net.router();
  };
  assert.equal(await withRoute(route('en0')), ROUTER);
  // A VPN on the Mac: the route names the VPN's far end. A route that names a link, or nothing.
  assert.equal(await withRoute(route('utun4')), null);
  assert.equal(await withRoute(route('en0').replace(ROUTER, 'link#14')), null);
  assert.equal(await withRoute(route('en0').replace(/ *gateway:[^\n]*\n/, '')), null);
});

test('the daily Telegram summary does not count how the Mac is connected among the things that need attention', async () => {
  const { telegramProblems } = await import('../src/system/health.ts');
  const items: import('../src/system/health.ts').HealthItem[] = [{ id: 'engines', level: 'ok' as const }, { id: 'network', level: 'warn' as const, params: { state: 'wifiUsed' } }, { id: 'disk', level: 'warn' as const, params: { gb: 12 } }, { id: 'vpn', level: 'error' as const }, { id: 'paused', level: 'info' as const }];
  assert.deepEqual(telegramProblems(items).map((i) => i.id), ['disk', 'vpn']);
  // The summary itself counts through it.
  const notifier = fs.readFileSync(new URL('../src/notify/notifier.ts', import.meta.url), 'utf8');
  assert.match(notifier, /const problems = telegramProblems\(await buildHealth\(/);
});
