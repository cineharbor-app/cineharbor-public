// Every play CineHarbor starts first mends a subtitle choice of Plex's that points at a file that is gone (docs 8.20):
// on the LG TV and Plex players (`pickTracks`, also the "Watch in Plex" link), and over Google Cast, AirPlay and Plex
// for Apple TV (the item read for the play, `readForPlay`). 6 Dec 2026: such a choice failed the film on the TV and
// over Google Cast ("Playback Error"). Made-up titles.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { StaleSubs, readForPlay, type StalePlex, type SubInfo } from '../src/plex/stalesubs.ts';
import { pickTracks } from '../src/plex/sound.ts';

const sub = (id: number, lang: SubInfo['lang']): SubInfo => ({ id, lang, code: lang, forced: false, hi: false, sidecar: true, plain: true });

/** A Plex whose film (key 4711, part 70) has the owner's Hebrew file 703 chosen; that file was renamed to 704. */
function fakePlex(o: { neverReads?: boolean } = {}) {
  const w = { selected: 703 as number | null, subs: [sub(703, 'he'), sub(705, 'en')], gone: new Set([703]), steps: [] as string[] };
  const plex: StalePlex = {
    read: async () => ({ part: 70, selected: w.selected, subs: [...w.subs] }),
    served: async (id) => !w.gone.has(id),
    refresh: async () => {
      w.steps.push('refresh');
      if (o.neverReads) return;
      w.subs = [sub(704, 'he'), sub(705, 'en')];
      w.selected = null;
    },
    select: async (_part, id) => {
      w.steps.push(`select ${id}`);
      w.selected = id;
    },
    watching: async () => false,
    recent: async () => [],
    inFolders: async () => new Map(),
  };
  const mem = new Map<string, unknown>();
  let now = 1_000_000;
  StaleSubs.instance = new StaleSubs({ get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k, v) => void mem.set(k, structuredClone(v)), plex: () => plex, now: () => now, sleep: async (ms) => void (now += ms), log: () => {} });
  return w;
}

afterEach(() => {
  StaleSubs.instance = null;
});

test("a play on a TV first mends a subtitle choice pointing at a gone file, before the subtitle pick reads the title (6 Dec 2026)", async () => {
  const w = fakePlex();
  const plexClient = {
    preferSubtitles: async () => {
      w.steps.push('pick');
      return null;
    },
  };
  const logs: string[] = [];
  await pickTracks(plexClient as never, { get: () => null, set: () => {} }, '4711', { get: () => null, set: () => {} }, { log: (m) => logs.push(m) });
  assert.deepEqual(w.steps, ['refresh', 'select 704', 'pick'], 'Plex read the title again and the Hebrew file it became was chosen, then the pick');
  assert.equal(w.selected, 704);
  assert.ok(logs.some((l) => /same language is selected/.test(l)));
});

test("a play over Google Cast, AirPlay or Plex for Apple TV reads the title only after the mend, so it never sends the gone file", async () => {
  const w = fakePlex();
  const got = await readForPlay('4711', async () => {
    w.steps.push('read for the play');
    return { selected: w.selected };
  });
  assert.deepEqual(w.steps, ['refresh', 'select 704', 'read for the play']);
  assert.equal(got.selected, 704);
});

test("a mend that cannot finish in time never stops the play: it goes on after a few seconds", async () => {
  fakePlex({ neverReads: true });
  const got = await readForPlay('4711', async () => 'read');
  assert.equal(got, 'read');
  // No machine running (a test of something else, a tool): the play reads at once.
  StaleSubs.instance = null;
  assert.equal(await readForPlay('4711', async () => 'read'), 'read');
});

test("a play that waited past the limit is read with no gone subtitle file in it, so CineHarbor's own players never pick it", async () => {
  const w = fakePlex({ neverReads: true });
  const got = await readForPlay('4711', async () => ({ Media: [{ Part: [{ id: 70, Stream: [{ id: 703, streamType: 3 }, { id: 705, streamType: 3 }] }] }] }));
  assert.deepEqual(got.Media[0].Part[0].Stream.map((x) => x.id), [705]);
  assert.equal(w.selected, 0, 'no subtitle chosen for this play (0: none)');
});

test("a play on a TV says at once that Plex is fixing the subtitles (the request need not wait), and plays with none past the limit rather than fail", async () => {
  const w = fakePlex({ neverReads: true });
  const { playOnTv, fixingSubtitles, stopRelay } = await import('../src/tv/tvs.ts');
  const { trackPlay, notePlaySubtitles, playStatus } = await import('../src/tv/playstatus.ts');
  const P = { id: 'PX', name: 'Study TV', product: 'Plex HTPC', address: [10, 0, 0, 9].join('.') };
  const sent: string[] = [];
  const plex = {
    playOn: async () => void sent.push(`play (subtitle ${w.selected})`),
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async () => null,
    reportTimeline: async () => {},
    playerCommand: async () => {},
    machineId: async () => 'srv',
  };
  const mem = new Map<string, string>();
  const state = { get: <T,>(k: string) => (mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null), set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)) };
  const steps: string[] = [];
  const job = playOnTv(state as never, plex as never, 'plex:PX', '4711', 'srv', () => {}, { subtitles: (s) => (steps.push(s), notePlaySubtitles('plex:PX', '4711', s)) });
  trackPlay('plex:PX', '4711', job);
  const told = await Promise.race([fixingSubtitles('plex:PX', job).then(() => 'fixing'), job.then(() => 'ended first')]);
  assert.equal(told, 'fixing', 'told before the play ends: the request answers at once');
  await job;
  stopRelay('PX');
  assert.deepEqual(steps, ['fixing', 'off']);
  assert.deepEqual(sent, ['play (subtitle 0)'], 'played with no subtitle, never with the gone file');
  assert.equal(playStatus('plex:PX', '4711').subtitles, 'off', 'the page can say it plays without subtitles this time');
});
