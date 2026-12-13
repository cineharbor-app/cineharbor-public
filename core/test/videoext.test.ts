import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addVideoExtension } from '../src/engines/stalled.ts';

// 13 Dec 2026: a film finished, but its one video file had no extension (the release named it "… KLRK)"), and the films
// engine refused it for ever: "Invalid video file, unsupported extension: ''". The file is a Matroska file all the same.
const rec = (o: Record<string, unknown> = {}) => ({
  id: 1,
  title: 'Salt Road (1985) (2160p BluRay x265 10bit HDR KLRK)',
  downloadId: 'ABC123',
  trackedDownloadState: 'importPending',
  statusMessages: [{ title: 'Salt Road (1985) (2160p BluRay x265 10bit HDR KLRK)', messages: ["Invalid video file, unsupported extension: ''"] }],
  ...o,
});
const MKV = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
const MP4 = Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const GB = 1024 ** 3;

function world(files: { name: string; size: number }[], head: Buffer | null = MKV) {
  const renamed: [string, string, string][] = [];
  const read: string[] = [];
  const lines: string[] = [];
  const d = {
    files: async () => files,
    savePath: async () => '/disks/tm3/.disk-downloads/Salt Road (1985) (2160p KLRK)',
    hostPath: (p: string) => p.replace('/disks/tm3', '/Volumes/Disk3/CineHarbor'),
    head: async (p: string) => (read.push(p), head),
    rename: async (h: string, a: string, b: string) => void renamed.push([h, a, b]),
  };
  return { d, renamed, read, lines, log: (m: string) => lines.push(m) };
}

test('a finished download whose one video has no extension gets the one its first bytes say, once, and the engine can take it', async () => {
  const w = world([{ name: 'Salt Road (1985) (2160p BluRay x265 10bit HDR KLRK)', size: 12.4 * GB }]);
  const tried = new Set<string>();
  assert.equal(await addVideoExtension(w.d, [rec()], tried, w.log), 1);
  assert.deepEqual(w.renamed, [['abc123', 'Salt Road (1985) (2160p BluRay x265 10bit HDR KLRK)', 'Salt Road (1985) (2160p BluRay x265 10bit HDR KLRK).mkv']]);
  assert.deepEqual(w.read, ['/Volumes/Disk3/CineHarbor/.disk-downloads/Salt Road (1985) (2160p KLRK)/Salt Road (1985) (2160p BluRay x265 10bit HDR KLRK)']);
  assert.match(w.lines[0], /no extension.*\.mkv/);
  // Once per run of Core.
  assert.equal(await addVideoExtension(w.d, [rec()], tried, w.log), 0);
  assert.equal(w.renamed.length, 1);
  // An MP4 file is given ".mp4".
  const m = world([{ name: 'Salt Road', size: 2 * GB }], MP4);
  await addVideoExtension(m.d, [rec()], new Set(), m.log);
  assert.equal(m.renamed[0][2], 'Salt Road.mp4');
});

test('nothing is renamed on a guess: first bytes of no known video, not read, two big files, a small one, or another message', async () => {
  const cases: [ReturnType<typeof world>, ReturnType<typeof rec>][] = [
    [world([{ name: 'Salt Road', size: 12 * GB }], Buffer.from('PK\u0003\u0004 an archive')), rec()],
    [world([{ name: 'Salt Road', size: 12 * GB }], null), rec()],
    [world([{ name: 'Salt Road A', size: 6 * GB }, { name: 'Salt Road B', size: 6 * GB }]), rec()],
    [world([{ name: 'Salt Road', size: 50 * 1024 ** 2 }]), rec()],
    [world([{ name: 'Salt Road', size: 12 * GB }]), rec({ statusMessages: [{ messages: ['Not an upgrade for existing movie file(s)'] }] })],
    [world([{ name: 'Salt Road.mkv', size: 12 * GB }]), rec()],
    [world([{ name: 'Salt Road', size: 12 * GB }]), rec({ trackedDownloadState: 'downloading' })],
  ];
  for (const [w, r] of cases) {
    assert.equal(await addVideoExtension(w.d, [r], new Set(), w.log), 0);
    assert.deepEqual(w.renamed, []);
  }
});

test('a name with dots in it ("EAC3 2.0 KLRK)") is no extension, and folders in the torrent are kept', async () => {
  const w = world([
    { name: 'Salt Road (1985)/Salt Road (1985) EAC3 2.0 KLRK)', size: 12 * GB },
    { name: 'Salt Road (1985)/info.nfo', size: 2000 },
  ]);
  assert.equal(await addVideoExtension(w.d, [rec()], new Set(), w.log), 1);
  assert.deepEqual(w.renamed[0].slice(1), ['Salt Road (1985)/Salt Road (1985) EAC3 2.0 KLRK)', 'Salt Road (1985)/Salt Road (1985) EAC3 2.0 KLRK).mkv']);
});
