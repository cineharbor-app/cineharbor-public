import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finishResume, pauseDownloads, resumeDownloads } from '../src/engines/pause.ts';

// The end of the library switch and of Stop everything resume the downloads right after qBittorrent starts.
// It may still be getting some torrents ready (they read "checking", or are not listed yet): those must be
// started once they are, not left stopped for good.

function setup(torrents: { hash: string; state: string; progress: number }[], hashes: string[]) {
  const mem = new Map<string, unknown>([['downloads.paused', { at: '2026-11-09T10:00:00Z', hashes }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        setPreferences: async () => {},
        torrents: async () => torrents.map((t) => ({ ...t })),
        stopTorrents: async (h: string[]) => {
          for (const t of torrents) if (h.includes(t.hash)) t.state = 'stoppedDL';
        },
        startTorrents: async (h: string[]) => {
          for (const t of torrents) if (h.includes(t.hash)) t.state = 'downloading';
        },
      },
      prowlarr: { get: async () => [], put: async () => {}, post: async () => {} },
    }),
  };
  return { state, stack: stack as never, mem };
}

test('resume right after the engines start: a paused download qBittorrent was still getting ready is started by the next guard round', async () => {
  const torrents = [
    { hash: 'a', state: 'stoppedDL', progress: 0.5 },
    { hash: 'b', state: 'checkingResumeData', progress: 0.5 },
  ];
  const { state, stack } = setup(torrents, ['a', 'b']);
  await resumeDownloads(stack, state as never);
  assert.equal(state.get('downloads.paused'), null, 'the pause itself is over (Stop everything and the switch count on that)');
  torrents[1].state = 'stoppedDL'; // qBittorrent has it ready now
  assert.equal(await finishResume(stack, state as never), 1);
  assert.deepEqual(torrents.map((t) => t.state), ['downloading', 'downloading'], 'a paused download was left stopped');
  assert.equal(state.get('downloads.resuming'), null);
});

test('a paused download that qBittorrent does not list yet is started once it shows up', async () => {
  const torrents = [{ hash: 'a', state: 'stoppedDL', progress: 0.5 }];
  const { state, stack } = setup(torrents, ['a', 'b']);
  await resumeDownloads(stack, state as never);
  assert.equal(await finishResume(stack, state as never), 0); // still not there: tried again next round
  torrents.push({ hash: 'b', state: 'stoppedDL', progress: 0.2 });
  assert.equal(await finishResume(stack, state as never), 1);
  assert.deepEqual(torrents.map((t) => t.state), ['downloading', 'downloading']);
});

test('finishing a resume gives up on a download qBittorrent is still working on only after six hours, and a new pause wins over it', async () => {
  const torrents = [{ hash: 'b', state: 'checkingResumeData', progress: 0.5 }];
  const { state, stack, mem } = setup(torrents, ['b']);
  await resumeDownloads(stack, state as never);
  mem.set('downloads.resuming', { hashes: ['b'], since: new Date(Date.now() - 6 * 60 * 60_000 - 60_000).toISOString() });
  assert.equal(await finishResume(stack, state as never), 0);
  assert.equal(state.get('downloads.resuming'), null, 'still waiting after six hours');

  mem.set('downloads.paused', { at: '2026-11-09T11:00:00Z', hashes: ['b'] });
  await resumeDownloads(stack, state as never);
  assert.ok(state.get('downloads.resuming'));
  await pauseDownloads(stack, state as never); // the owner pauses again before it is ready
  assert.equal(state.get('downloads.resuming'), null);
  torrents[0].state = 'stoppedDL';
  assert.equal(await finishResume(stack, state as never), 0);
  assert.equal(torrents[0].state, 'stoppedDL', 'started during the new pause');
});

test('finishing a resume leaves alone what new-only keeps waiting', async () => {
  const torrents = [{ hash: 'b', state: 'checkingResumeData', progress: 0.5 }];
  const { state, stack, mem } = setup(torrents, ['b']);
  await resumeDownloads(stack, state as never);
  mem.set('downloads.newOnly', { at: 't', mode: 'new', held: ['b'], allow: [] });
  torrents[0].state = 'stoppedDL';
  assert.equal(await finishResume(stack, state as never), 0);
  assert.equal(torrents[0].state, 'stoppedDL');
});

test('a second Resume (a double tap, the other device) does not make the guard forget the downloads the first one left for it', async () => {
  // qBittorrent has just started: 'b' is still being checked when the first Resume comes.
  const torrents = [
    { hash: 'a', state: 'stoppedDL', progress: 0.5 },
    { hash: 'b', state: 'checkingResumeData', progress: 0.4 },
  ];
  const { state, stack } = setup(torrents, ['a', 'b']);
  await resumeDownloads(stack, state as never);
  assert.equal(torrents[0].state, 'downloading');
  assert.deepEqual(state.get<{ hashes: string[] }>('downloads.resuming')?.hashes, ['b'], 'the first resume leaves b to the guard');
  // The same tap again: there is no pause any more, and nothing new to remember.
  await resumeDownloads(stack, state as never);
  torrents[1].state = 'stoppedDL'; // qBittorrent is done checking b
  await finishResume(stack, state as never);
  assert.equal(torrents[1].state, 'downloading', 'b stays stopped for good: no pause on record, nothing will start it');
});

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

test('a paused download still being rechecked after half an hour is started when it is ready (a long recheck on a USB disk)', async () => {
  const torrents = [{ hash: 'b', state: 'checkingDL', progress: 0.4 }];
  const { state, stack, mem } = setup(torrents, ['b']);
  await resumeDownloads(stack, state as never);
  mem.set('downloads.resuming', { hashes: ['b'], since: ago(31) });
  const logs: string[] = [];
  assert.equal(await finishResume(stack, state as never, (m) => void logs.push(m)), 0);
  assert.deepEqual(state.get<{ hashes: string[] }>('downloads.resuming')?.hashes, ['b'], 'given up while qBittorrent was still checking it: nothing would ever start it');
  torrents[0].state = 'stoppedDL'; // the recheck is over
  assert.equal(await finishResume(stack, state as never, (m) => void logs.push(m)), 1);
  assert.equal(torrents[0].state, 'downloading');
  assert.equal(state.get('downloads.resuming'), null);
});

test('a download that is ready at the first look after a long sleep of the Mac is started, however long ago the resume was', async () => {
  const torrents = [{ hash: 'b', state: 'stoppedDL', progress: 0.4 }];
  const { state, stack, mem } = setup(torrents, ['b']);
  mem.set('downloads.paused', null);
  mem.set('downloads.resuming', { hashes: ['b'], since: ago(40) });
  assert.equal(await finishResume(stack, state as never), 1);
  assert.equal(torrents[0].state, 'downloading');
});

test('a download that never shows up again is given up after half an hour, and the log names it and the way out', async () => {
  const torrents = [
    { hash: 'gone-disk', name: 'Lost.Movie.2024', state: 'missingFiles', progress: 0.4 },
    { hash: 'other', state: 'downloading', progress: 0.2 },
  ];
  const { state, stack, mem } = setup(torrents, []);
  mem.set('downloads.paused', null);
  mem.set('downloads.resuming', { hashes: ['gone-disk', 'deleted-meanwhile'], since: ago(31) });
  const logs: string[] = [];
  assert.equal(await finishResume(stack, state as never, (m) => void logs.push(m)), 0);
  assert.equal(state.get('downloads.resuming'), null);
  assert.equal(logs.length, 1, 'given up without a word: a download stopped for good, no pause shown, nothing in the log');
  assert.match(logs[0], /Lost\.Movie\.2024/);
  assert.match(logs[0], /Pause/);
});

test('half an hour after a resume, paused downloads that are no longer in qBittorrent are dropped as gone, not called "never became ready to start"', async () => {
  const torrents = [
    { hash: 'a', state: 'stoppedDL', progress: 0.5 },
    { hash: 'c', state: 'checkingResumeData', progress: 0.5 },
  ];
  const { state, stack, mem } = setup(torrents, ['a', 'gone1', 'gone2', 'c']);
  await resumeDownloads(stack, state as never);
  mem.set('downloads.resuming', { ...(mem.get('downloads.resuming') as object), since: new Date(Date.now() - 31 * 60_000).toISOString() });
  const logs: string[] = [];
  await finishResume(stack, state as never, (m) => logs.push(m));
  assert.ok(!logs.some((l) => /never became ready/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /2 paused download\(s\) are no longer in qBittorrent/.test(l)), logs.join('\n'));
  // The one qBittorrent is still checking is still waited for; the gone ones are no longer counted.
  assert.deepEqual((state.get('downloads.resuming') as { hashes: string[] }).hashes, ['c']);
});

test('a list of qBittorrent\'s that comes back empty drops nothing as gone', async () => {
  const torrents: { hash: string; state: string; progress: number }[] = [];
  const { state, stack, mem } = setup(torrents, ['a', 'b']);
  await resumeDownloads(stack, state as never);
  mem.set('downloads.resuming', { hashes: ['a', 'b'], since: new Date(Date.now() - 31 * 60_000).toISOString() });
  const logs: string[] = [];
  await finishResume(stack, state as never, (m) => logs.push(m));
  assert.ok(!logs.some((l) => /no longer in qBittorrent/.test(l)), logs.join('\n'));
});
