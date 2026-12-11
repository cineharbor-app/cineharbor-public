import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoRoomError, judgeRoom, roomForTake, setRoomCheck, stopLineOf } from '../src/engines/roomcheck.ts';
import { takeSeriesPack } from '../src/engines/seriespacks.ts';

const TB = 1e12;
const GB = 1e9;

test('a take that fits goes ahead; one that does not, or whose disk could not be read, takes nothing', () => {
  assert.equal(stopLineOf(24 * TB), 200 * GB);
  assert.equal(stopLineOf(1 * TB), 100 * GB);
  assert.deepEqual(judgeRoom('Main', 50 * GB, { mounted: true, space: { size: 24 * TB, free: 400 * GB }, reserved: 100 * GB }), { ok: true });
  // The bytes still to come of its torrents count: 400 − 180 = 220 GB, under 200 + 50.
  assert.equal(judgeRoom('Main', 50 * GB, { mounted: true, space: { size: 24 * TB, free: 400 * GB }, reserved: 180 * GB }).ok, false);
  assert.match((judgeRoom('Main', 0, { mounted: false, space: null, reserved: 0 }) as { why: string }).why, /not connected/);
  assert.match((judgeRoom('Main', 0, { mounted: true, space: null, reserved: 0 }) as { why: string }).why, /could not be read/);
  assert.match((judgeRoom('Main', 0, { mounted: true, space: { size: 24 * TB, free: 9 * TB }, reserved: null }) as { why: string }).why, /download list/);
});

test('a torrent added a moment ago, still being checked by the download program, does not make the room check refuse: it counts whole; a list still loading at its start tells nothing', async () => {
  const { reservedOn } = await import('../src/engines/roomcheck.ts');
  const { listTellsNothing } = await import('../src/system/quietall.ts');
  const now = Date.parse('2026-12-07T05:06:23Z');
  const s = (ms: number) => Math.floor((now - ms) / 1000);
  const diskOf = (p: string) => (p.startsWith('/data') ? 'main' : p.startsWith('/disks/three') ? 'three' : null);
  const o = { diskOf, now, tellsNothing: (l: { state?: string }[]) => listTellsNothing(l, null, now) };
  // As on the owner's Mac (7 Dec): a whole-show pack downloading on Main, a season pack taken three seconds ago (every new
  // torrent passes through `checkingResumeData` first), seeding torrents, and one of another disk.
  const list = [
    { hash: 'a', state: 'downloading', progress: 0.02, save_path: '/data/.downloads/packs', amount_left: 200 * GB, size: 204 * GB, total_size: 204 * GB, added_on: s(45_000) },
    { hash: 'b', state: 'checkingResumeData', progress: 0, save_path: '/data/.downloads/packs', amount_left: 0, size: 42 * GB, total_size: 42 * GB, added_on: s(3_000) },
    { hash: 'c', state: 'stalledUP', progress: 1, save_path: '/data/.downloads', amount_left: 0, size: 60 * GB, total_size: 60 * GB, added_on: s(86_400_000) },
    { hash: 'd', state: 'downloading', progress: 0.1, save_path: '/disks/three/.disk-downloads', amount_left: 30 * GB, size: 33 * GB, total_size: 33 * GB, added_on: s(60_000) },
  ];
  const reserved = reservedOn(list, 'main', o);
  assert.equal(reserved, 242 * GB, 'the new one counts by its whole size, the other disk’s not at all');
  assert.deepEqual(judgeRoom('Shelf1', 58 * GB, { mounted: true, space: { size: 22_352 * GB, free: 5_037 * GB }, reserved }), { ok: true });
  // qBittorrent loading its list at its own start: a torrent of days ago reads `checkingResumeData`. Not read (rule 6).
  assert.equal(reservedOn([...list, { hash: 'e', state: 'checkingResumeData', progress: 0, save_path: '/data/.downloads', amount_left: 0, size: GB, total_size: GB, added_on: s(5 * 86_400_000) }], 'main', o), null);
  assert.equal(reservedOn(null, 'main', o), null);
});
