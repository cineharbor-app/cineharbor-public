import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStalledCleaner } from '../src/engines/stalled.ts';
import { FAKES_KEY, fakesStateLine, type FakeRecord } from '../src/engines/fakes.ts';
const EXE = '/data/.downloads/Nocturne S01E05 Solitude 1080p WEB H264-GRP.exe';

type Fake = { torrents: Record<string, unknown>[]; trackers: Record<string, string[]>; files: Record<string, { name: string }[] | null>; queue: Record<string, unknown>[]; deleteFails?: boolean };

const store = () => {
  const m = new Map<string, string>();
  return { get: <T>(k: string) => (m.has(k) ? (JSON.parse(m.get(k)!) as T) : null), set: (k: string, v: unknown) => void m.set(k, JSON.stringify(v)) };
};

async function runOnce(f: Fake, st = store()) {
  const calls: string[] = [];
  const sonarr = {
    get: async (p: string) => (p.startsWith('/queue') ? { records: f.queue } : p.startsWith('/history') ? { records: [] } : []),
    delete: async (p: string) => {
      calls.push(`sonarr DELETE ${p}`);
      if (f.deleteFails) throw new Error('timeout');
    },
    post: async (p: string, b: unknown) => void calls.push(`sonarr POST ${p} ${JSON.stringify(b)}`),
  };
  const radarr = { get: async () => ({ records: [] }), delete: async () => {}, post: async () => {} };
  const qbit = {
    torrents: async () => f.torrents.map((t) => ({ save_path: '/data/.downloads', ...t })),
    trackers: async (h: string) => {
      if (!f.trackers[h]) throw new Error('qBittorrent did not answer');
      return f.trackers[h];
    },
    files: async (h: string) => {
      const x = f.files[h];
      if (!x) throw new Error('qBittorrent did not answer');
      return x;
    },
    deleteTorrents: async (h: string[], files: boolean) => void calls.push(`qbit delete ${h.join('|')} files=${files}`),
    setFilePriority: async () => {},
    stopTorrents: async () => {},
    startTorrents: async () => {},
    recheck: async () => {},
  };
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit, sonarr, radarr }) };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fakes-'));
  const stop = startStalledCleaner(stack as never, { get: () => ({ setupComplete: true, libraryRoot: root }) } as never, () => {}, { intervalMs: 40, store: st as never });
  await new Promise((r) => setTimeout(r, 150));
  stop();
  await new Promise((r) => setTimeout(r, 50));
  return { calls, st };
}

const rec = (id: number, downloadId: string, o: Record<string, unknown> = {}) => ({
  id, downloadId, title: 'Nocturne S01E05 Solitude 1080p WEB H264-GRP', indexer: 'Public', episodeId: 55, seriesId: 5, trackedDownloadState: 'importPending',
  statusMessages: [{ messages: [`No files found are eligible for import in ${EXE}`] }], ...o,
});
const torrent = (hash: string, tracker = 'udp://open.tracker:1337') => ({ hash, name: 'Nocturne S01E05 Solitude 1080p WEB H264-GRP', state: 'stoppedUP', category: 'tv', tracker, progress: 1, size: 0 });
const exeOnly = [{ name: 'Nocturne S01E05 Solitude 1080p WEB H264-GRP.exe' }];

test('a finished download that is only a program is removed with the engine\'s blocklist, its files deleted, and the episode looked for again', async () => {
  const { calls, st } = await runOnce({ torrents: [torrent('fa01')], trackers: { fa01: ['udp://open.tracker:1337'] }, files: { fa01: exeOnly }, queue: [rec(1, 'FA01')] });
  assert.ok(calls.includes('sonarr DELETE /queue/1?removeFromClient=true&blocklist=true&skipRedownload=true'));
  assert.ok(calls.some((c) => c.startsWith('sonarr POST /command') && c.includes('"EpisodeSearch"') && c.includes('[55]')));
  const r = st.get<FakeRecord[]>(FAKES_KEY)!;
  assert.deepEqual(r.map((x) => [x.hash, x.phase, x.searched]), [['fa01', 'removed', true]]);
  assert.match(fakesStateLine(st.get, Date.now()).state, /1 removed and looked for again/);
});

test('a release with a real video beside a stray program is no fake: nothing is removed', async () => {
  const msgs = [{ messages: ["Caution: Found executable file with extension: '.exe'"] }];
  const { calls, st } = await runOnce({
    torrents: [torrent('fa03')], trackers: { fa03: ['udp://open.tracker:1337'] },
    files: { fa03: [{ name: 'Nocturne.S01E05/Nocturne.S01E05.1080p.WEB.H264-GRP.mkv' }, { name: 'Nocturne.S01E05/setup.exe' }] },
    queue: [rec(3, 'FA03', { statusMessages: msgs })],
  });
  assert.deepEqual(calls.filter((c) => c.includes('DELETE') || c.includes('Search')), []);
  assert.equal(st.get(FAKES_KEY), null);
});

test('an engine that does not answer has done nothing: no search, and the next round tries again; a file list not read acts on nothing', async () => {
  const st = store();
  const a = await runOnce({ torrents: [torrent('fa04')], trackers: { fa04: ['udp://open.tracker:1337'] }, files: { fa04: exeOnly }, queue: [rec(4, 'FA04')], deleteFails: true }, st);
  assert.ok(a.calls.some((c) => c.includes('DELETE /queue/4')));
  assert.ok(!a.calls.some((c) => c.includes('Search')));
  assert.deepEqual(st.get<FakeRecord[]>(FAKES_KEY)!.map((x) => x.phase), ['removing']);
  // The next run, the engine answering: done.
  const b = await runOnce({ torrents: [torrent('fa04')], trackers: { fa04: ['udp://open.tracker:1337'] }, files: { fa04: exeOnly }, queue: [rec(4, 'FA04')] }, st);
  assert.ok(b.calls.some((c) => c.includes('EpisodeSearch')));
  assert.deepEqual(st.get<FakeRecord[]>(FAKES_KEY)!.map((x) => x.phase), ['removed']);
  // qBittorrent not answering for the file list: nothing at all.
  const c = await runOnce({ torrents: [torrent('fa05')], trackers: { fa05: ['udp://open.tracker:1337'] }, files: { fa05: null }, queue: [rec(5, 'FA05')] });
  assert.deepEqual(c.calls.filter((x) => x.includes('DELETE') || x.includes('Search')), []);
});
