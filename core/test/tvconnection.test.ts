import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionWord, tvConnections } from '../src/tv/connection.ts';

// Each LG TV's own word on how it is connected, for the report. Made-up addresses are put together here so that no
// file of the repository holds text that looks like one.
const ip = (...n: number[]) => n.join('.');

test("a TV's own answer becomes one of three words: by cable, by Wi-Fi, not said", () => {
  assert.equal(connectionWord({ returnValue: true, wired: { state: 'connected', interfaceName: 'eth0', ipAddress: ip(192, 168, 1, 40) }, wifi: { state: 'disconnected' } }), 'by cable');
  assert.equal(connectionWord({ returnValue: true, wired: { state: 'disconnected' }, wifi: { state: 'connected', ssid: 'made-up network', ipAddress: ip(192, 168, 1, 41) } }), 'by Wi-Fi');
  // Both at once: the TV says both; the cable is named (it is the one a TV uses first).
  assert.equal(connectionWord({ wired: { state: 'connected' }, wifi: { state: 'connected' } }), 'by cable');
  for (const r of [null, undefined, {}, { wired: { state: 'disconnected' }, wifi: { state: 'disconnected' } }, { wired: 'connected' }, 'connected']) assert.equal(connectionWord(r), 'not said');
});

test('every paired TV is asked once, side by side; one that is off, fails or never answers is "not said", and one that was never paired is not asked at all', async () => {
  const asked: string[] = [];
  const tvs = [
    { id: 'a', ip: ip(192, 168, 1, 40), name: 'Den TV', clientKey: 'k1' },
    { id: 'b', ip: ip(192, 168, 1, 41), name: 'Study TV', clientKey: 'k2' },
    { id: 'c', ip: ip(192, 168, 1, 42), clientKey: 'k3' },
    { id: 'd', ip: ip(192, 168, 1, 43), clientKey: 'k4' },
    { id: 'e', ip: ip(192, 168, 1, 44) },
  ];
  const t0 = Date.now();
  const words = await tvConnections(
    tvs,
    async (tv) => {
      asked.push(tv.id);
      if (tv.id === 'a') return { wired: { state: 'connected', ipAddress: tv.ip }, wifi: { state: 'disconnected' } };
      if (tv.id === 'b') return { wired: { state: 'disconnected' }, wifi: { state: 'connected', ssid: 'made-up network' } };
      if (tv.id === 'c') throw new Error(`tv_unreachable: connect EHOSTUNREACH ${tv.ip}`);
      return new Promise(() => {});
    },
    60,
  );
  assert.ok(Date.now() - t0 < 2000, 'a TV that never answers does not hold the others');
  assert.deepEqual(asked.sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual([...words], [['a', 'by cable'], ['b', 'by Wi-Fi'], ['c', 'not said'], ['d', 'not said'], ['e', 'not said']]);
  // The words are all that comes out: no address, no network's name.
  assert.ok(!/\d+\.\d+\.\d+\.\d+|made-up/.test(JSON.stringify([...words])));
});
