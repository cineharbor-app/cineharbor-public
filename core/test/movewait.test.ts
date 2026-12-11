import { test } from 'node:test';
import assert from 'node:assert/strict';

// A move between library disks of a title that plays now waits until that viewing ends, then starts by itself
// (core/src/system/librarydisks.ts, the rules in core/src/system/movewait.ts; docs/STATE-MACHINES.md 6.3).

const min = 60_000;
type Look = { player: string; name: string; page: { kind: 'movie' | 'tv'; id: number; season?: number; episode?: number } | null; item: { kind: 'movie' | 'episode' } | null };
const film = (id: number, name = 'Den TV'): Look => ({ player: `p-${name}`, name, page: { kind: 'movie', id }, item: { kind: 'movie' } });
const episodeOf = (id: number, name = 'Den TV'): Look => ({ player: `p-${name}`, name, page: { kind: 'tv', id, season: 2, episode: 5 }, item: { kind: 'episode' } });

/** Runs `fn` with the clock under the test's control. */
async function withClock(fn: (clock: { now: number }) => Promise<void>) {
  const real = Date.now;
  const clock = { now: real() };
  Date.now = () => clock.now;
  try {
    await fn(clock);
  } finally {
    Date.now = real;
  }
}

/**
 * LibraryDisks over a Map-backed store, two films and a show on the main disk, a second disk "fast" with `free` bytes,
 * and what plays from `plays` (an array of players, or null: Plex did not answer). `mem` may be shared, as after a restart.
 */
async function rig(o: { plays?: () => Look[] | null; mounted?: () => boolean; free?: () => number; movies?: () => unknown[]; shows?: () => unknown[]; mem?: Map<string, unknown>; put?: () => Promise<void> } = {}) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = o.mem ?? new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const calls: string[] = [];
  const st = { libraryRoot: '/srv/library/CineHarbor', libraryDisks: [{ slug: 'fast', name: 'Fast', root: '/srv/fast/CineHarbor' }], newItemsDisk: 'main' };
  const settings = { get: () => st, update: () => {} };
  const movies = o.movies ?? (() => [{ id: 1, title: 'A', path: '/data/Movies/A', sizeOnDisk: 50e9 }, { id: 2, title: 'B', path: '/data/Movies/B', sizeOnDisk: 20e9 }]);
  const shows = o.shows ?? (() => [{ id: 21, title: 'S', path: '/data/TV/S', statistics: { sizeOnDisk: 10e9 } }]);
  const engine = (name: string, all: () => unknown[]) => ({
    get: async (p: string) => (p === '/command' ? [] : all()),
    put: async (_p: string, body: { movieIds?: number[]; seriesIds?: number[] }) => {
      calls.push(`${name} move ${(body.movieIds ?? body.seriesIds ?? []).join(',')}`);
      await o.put?.();
    },
  });
  const stack = { holds: () => [], engines: () => ({ radarr: engine('radarr', movies), sonarr: engine('sonarr', shows) }) };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  Object.assign(d as unknown as Record<string, unknown>, {
    listDisks: async () => [{ mountPoint: '/srv/fast', availableBytes: o.free?.() ?? 1e12 }],
    mounted: () => o.mounted?.() ?? true,
    exists: () => false,
  });
  d.playingNow = async () => (o.plays ? o.plays() : []);
  const waits = () => (mem.get('disks.moveWaits') as { id: string; ids: number[]; tv: string | null; unknown?: boolean; kind: string; at: number }[] | undefined) ?? [];
  const ended = () => (mem.get('disks.moveWaitsEnded') as { id: string; outcome: string; error?: string }[] | undefined) ?? [];
  const jobs = () => (mem.get('disks.moves') as { ids: number[]; kind: string }[] | undefined) ?? [];
  return { d, mem, calls, waits, ended, jobs };
}

test('a move of a film that plays now is not sent to the engine: it is saved as a waiting job with the TV’s name, and holds back nothing', async () => {
  const x = await rig({ plays: () => [film(1)] });
  await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
  assert.deepEqual(x.calls, [], 'the engine was not asked');
  assert.deepEqual(x.jobs(), [], 'no move job: it would count as running');
  assert.equal(x.waits().length, 1);
  assert.deepEqual(x.waits()[0].ids, [1]);
  assert.equal(x.waits()[0].tv, 'Den TV');
  // Stop everything, the switch, a disconnect, adding or removing a disk and cleanup ask this.
  assert.equal(x.d.movesRunning(), false);
});

test('"anyway" passes the viewing mode’s hold, never a title that plays', async () => {
  const x = await rig({ plays: () => [film(1)] });
  x.d.viewingHold = () => true;
  await assert.rejects(() => x.d.move('movie', [1], 'fast', { anyway: true }), /title_playing/);
  assert.deepEqual(x.calls, []);
  assert.equal(x.waits().length, 1);
});

test('any episode of a show that plays makes the show’s move wait; another film that plays does not hold this one', async () => {
  const show = await rig({ plays: () => [episodeOf(21)] });
  await assert.rejects(() => show.d.move('tv', [21], 'fast'), /title_playing/);
  assert.deepEqual(show.calls, []);
  const other = await rig({ plays: () => [film(2, 'Bedroom TV')] });
  await other.d.move('movie', [1], 'fast');
  assert.deepEqual(other.calls, ['radarr move 1']);
  assert.deepEqual(other.waits(), []);
});

test('when Core cannot tell what plays, the move waits: Plex did not answer, or a player plays something whose page is not known', async () => {
  const silent = await rig({ plays: () => null });
  await assert.rejects(() => silent.d.move('movie', [1], 'fast'), /title_playing/);
  assert.equal(silent.waits()[0].tv, null);
  assert.equal(silent.waits()[0].unknown, true);
  const dim = await rig({ plays: () => [{ player: 'p1', name: 'Den TV', page: null, item: null }] });
  await assert.rejects(() => dim.d.move('movie', [1], 'fast'), /title_playing/);
  assert.deepEqual(dim.calls, []);
  // Plex says that player plays an episode: a film cannot be it, and moves now.
  const episode = await rig({ plays: () => [{ player: 'p1', name: 'Den TV', page: null, item: { kind: 'episode' } }] });
  await episode.d.move('movie', [1], 'fast');
  assert.deepEqual(episode.calls, ['radarr move 1']);
});

test('every other refusal of a move comes before the wait: a move refused for space is refused now, not after the viewing', async () => {
  const x = await rig({ plays: () => [film(1)], free: () => 10e9 });
  await assert.rejects(() => x.d.move('movie', [1], 'fast'), /not_enough_space/);
  assert.deepEqual(x.waits(), []);
});

test('a second tap of the same move gets the same waiting job back; a move of a waiting title to another disk is refused', async () => {
  const x = await rig({ plays: () => [film(1)] });
  const first = await x.d.move('movie', [1], 'fast').catch((e: { wait?: { id: string } }) => e.wait);
  const again = await x.d.move('movie', [1], 'fast').catch((e: { wait?: { id: string } }) => e.wait);
  assert.ok(first?.id);
  assert.equal(again?.id, first?.id);
  assert.equal(x.waits().length, 1);
  (x.d as unknown as { extra: () => unknown[] }).extra = () => [{ slug: 'fast', name: 'Fast', root: '/srv/fast/CineHarbor' }, { slug: 'old', name: 'Old', root: '/srv/old/CineHarbor' }];
  Object.assign(x.d as unknown as Record<string, unknown>, { listDisks: async () => [{ mountPoint: '/srv/fast', availableBytes: 1e12 }, { mountPoint: '/srv/old', availableBytes: 1e12 }] });
  await assert.rejects(() => x.d.move('movie', [1], 'old'), /move_waiting/);
  assert.equal(x.waits().length, 1);
});

test('a waiting move starts by itself once nothing of it has played for two minutes; a pause is still a viewing', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    const x = await rig({ plays: () => playing });
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    // Paused: Plex still lists the session (playingTitles leaves out only a stopped one).
    clock.now += 10 * min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, []);
    playing = [];
    await x.d.checkWaits(); // the first look that sees nothing of it
    clock.now += min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, [], 'not before two minutes');
    clock.now += min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, ['radarr move 1']);
    assert.deepEqual(x.waits(), []);
    assert.deepEqual(x.jobs().map((j) => j.ids), [[1]]);
    assert.equal(x.ended().at(-1)?.outcome, 'started');
  });
});

test('a title that plays again within the two minutes, or a look that tells nothing, starts the two minutes over', async () => {
  await withClock(async (clock) => {
    let playing: Look[] | null = [film(1)];
    const x = await rig({ plays: () => playing });
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    playing = [];
    await x.d.checkWaits();
    clock.now += min;
    playing = [film(1, 'Bedroom TV')];
    await x.d.checkWaits();
    assert.equal(x.waits()[0].tv, 'Bedroom TV', 'the line says where it plays now');
    playing = [];
    await x.d.checkWaits();
    clock.now += min;
    playing = null; // Plex did not answer: told nothing
    await x.d.checkWaits();
    playing = [];
    clock.now += min;
    await x.d.checkWaits();
    clock.now += min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, [], 'two minutes have not passed since the last look that told nothing');
    clock.now += min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, ['radarr move 1']);
  });
});

test('the start checks again as a fresh move does: a disk that filled up meanwhile ends the wait with that reason', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    let free = 1e12;
    const x = await rig({ plays: () => playing, free: () => free });
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    playing = [];
    free = 40e9;
    await x.d.checkWaits();
    clock.now += 2 * min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, []);
    assert.deepEqual(x.waits(), []);
    assert.deepEqual(x.ended().map((e) => [e.outcome, e.error]), [['failed', 'not_enough_space']]);
  });
});

test('a waiting move older than a day ends as too old; one whose titles left the library, or are on that disk already, ends as nothing left to move', async () => {
  await withClock(async (clock) => {
    const old = await rig({ plays: () => [film(1)] });
    await assert.rejects(() => old.d.move('movie', [1], 'fast'), /title_playing/);
    clock.now += 24 * 60 * min;
    await old.d.checkWaits();
    assert.deepEqual(old.waits(), []);
    assert.deepEqual(old.ended().map((e) => e.outcome), ['expired']);
    assert.deepEqual(old.calls, []);
    let movies: unknown[] = [{ id: 1, title: 'A', path: '/data/Movies/A', sizeOnDisk: 50e9 }];
    const gone = await rig({ plays: () => [film(1)], movies: () => movies });
    await assert.rejects(() => gone.d.move('movie', [1], 'fast'), /title_playing/);
    movies = [];
    await gone.d.checkWaits();
    assert.deepEqual(gone.waits(), []);
    assert.deepEqual(gone.ended().map((e) => e.outcome), ['gone']);
  });
});

test('a waiting move survives a restart of Core: a new run over the same store starts it once the title has stopped', async () => {
  await withClock(async (clock) => {
    const mem = new Map<string, unknown>();
    const before = await rig({ mem, plays: () => [film(1)] });
    await assert.rejects(() => before.d.move('movie', [1], 'fast'), /title_playing/);
    const after = await rig({ mem, plays: () => [] });
    await after.d.checkWaits();
    clock.now += 2 * min;
    await after.d.checkWaits();
    assert.deepEqual(after.calls, ['radarr move 1']);
    assert.deepEqual(after.waits(), []);
  });
});

test('one start at a time: two rounds at once start a waiting move once', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const x = await rig({ plays: () => playing, put: () => gate });
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    playing = [];
    await x.d.checkWaits();
    clock.now += 2 * min;
    const a = x.d.checkWaits();
    const b = x.d.checkWaits();
    open();
    await Promise.all([a, b]);
    await x.d.checkWaits();
    assert.deepEqual(x.calls, ['radarr move 1']);
    assert.equal(x.jobs().length, 1);
  });
});

test('while Stop everything, a library switch or a disconnect is on, a waiting move goes on waiting; it does not fail', async () => {
  for (const [key, value] of [
    ['quiet.all', { phase: 'stopped' }],
    ['migrate', { phase: 'switching' }],
    ['disks.disconnected', { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped' }],
  ] as const) {
    await withClock(async (clock) => {
      let playing: Look[] = [film(1)];
      const x = await rig({ plays: () => playing });
      await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
      playing = [];
      x.mem.set(key, value);
      await x.d.checkWaits();
      clock.now += 3 * min;
      await x.d.checkWaits();
      assert.deepEqual(x.calls, [], key);
      assert.equal(x.waits().length, 1, key);
      assert.deepEqual(x.ended(), [], key);
      x.mem.delete(key);
      await x.d.checkWaits();
      assert.deepEqual(x.calls, ['radarr move 1'], key);
    });
  }
});

test('while viewing mode holds heavy jobs, a waiting move tapped without "anyway" goes on waiting after its title stopped; one tapped "anyway" starts', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    const plain = await rig({ plays: () => playing });
    const anyway = await rig({ plays: () => playing });
    plain.d.viewingHold = () => true;
    anyway.d.viewingHold = () => true;
    await assert.rejects(() => plain.d.move('movie', [1], 'fast').catch((e) => Promise.reject(e)), /title_playing/);
    await assert.rejects(() => anyway.d.move('movie', [1], 'fast', { anyway: true }), /title_playing/);
    playing = [];
    for (const x of [plain, anyway]) await x.d.checkWaits();
    clock.now += 2 * min;
    for (const x of [plain, anyway]) await x.d.checkWaits();
    assert.deepEqual(plain.calls, []);
    assert.equal(plain.waits().length, 1);
    assert.deepEqual(anyway.calls, ['radarr move 1']);
  });
});

test('"Cancel" takes a waiting move off the list and says so; a cancel of one that is not waiting any more is refused', async () => {
  const x = await rig({ plays: () => [film(1)] });
  const w = await x.d.move('movie', [1], 'fast').catch((e: { wait: { id: string } }) => e.wait);
  assert.equal(x.d.cancelWait(w.id), true);
  assert.deepEqual(x.waits(), []);
  assert.deepEqual(x.ended().map((e) => e.outcome), ['cancelled']);
  assert.equal(x.d.cancelWait(w.id), false);
});

test('a start cut off by a restart: one whose move job was saved ends as started; one with no job waits again', async () => {
  await withClock(async (clock) => {
    const mem = new Map<string, unknown>();
    const at = clock.now - 10 * min;
    mem.set('disks.moveWaits', [
      { id: 'w1', kind: 'movie', ids: [1], titles: ['A'], to: 'fast', at, tv: 'Den TV', clearSince: at, starting: clock.now - 5 * min },
      { id: 'w2', kind: 'movie', ids: [2], titles: ['B'], to: 'fast', at, tv: 'Den TV', clearSince: at, starting: clock.now - 5 * min },
    ]);
    mem.set('disks.moves', [{ id: 'j1', kind: 'movie', ids: [1], titles: ['A'], to: 'fast', fromFolders: [], toFolder: '/disks/fast/Movies', bytes: 50e9, startedAt: clock.now - 5 * min + 1000 }]);
    const x = await rig({ mem, plays: () => [film(2)] });
    await x.d.checkWaits();
    assert.deepEqual(x.calls, []);
    assert.deepEqual(x.waits().map((w) => w.id), ['w2']);
    assert.deepEqual(x.ended().map((e) => [e.id, e.outcome]), [['w1', 'started']]);
  });
});

test('a start that a viewing begins under is not sent: the viewing mode’s hold asked right before the save keeps it waiting, and it starts after', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    let hold = false;
    let began = false;
    // Another film begins while the first start looks at what plays (the round already asked the hold before that look).
    const x = await rig({
      plays: () => {
        if (!began && (x?.waits()[0] as { starting?: number } | undefined)?.starting) hold = began = true;
        return playing;
      },
    });
    x.d.viewingHold = () => hold;
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    playing = [];
    await x.d.checkWaits();
    clock.now += 2 * min;
    await x.d.checkWaits();
    assert.equal(began, true, 'the hold turned on during the start');
    assert.deepEqual(x.calls, [], 'nothing copied under that viewing');
    assert.equal(x.waits().length, 1, 'it still waits');
    assert.equal((x.waits()[0] as { starting?: number }).starting, undefined);
    assert.deepEqual(x.ended(), []);
    hold = false;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, ['radarr move 1']);
  });
});

test('a disk that is away at the start (a USB drop) keeps the move waiting; it starts once the disk is back, within the day', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    let there = true;
    const x = await rig({ plays: () => playing, mounted: () => there });
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    playing = [];
    await x.d.checkWaits();
    clock.now += 2 * min;
    there = false;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, []);
    assert.equal(x.waits().length, 1);
    assert.deepEqual(x.ended(), [], 'not ended as failed');
    there = true;
    clock.now += min;
    await x.d.checkWaits();
    assert.deepEqual(x.calls, ['radarr move 1']);
  });
});

test('"starting" is saved before the engine is asked, and Cancel during the start is refused: the move goes on and ends as started', async () => {
  await withClock(async (clock) => {
    let playing: Look[] = [film(1)];
    let seen: { starting?: number } | undefined;
    let cancelled: boolean | undefined;
    let x!: Awaited<ReturnType<typeof rig>>;
    x = await rig({
      plays: () => playing,
      put: async () => {
        seen = x.waits()[0] as { starting?: number };
        cancelled = x.d.cancelWait(x.waits()[0].id);
      },
    });
    await assert.rejects(() => x.d.move('movie', [1], 'fast'), /title_playing/);
    playing = [];
    await x.d.checkWaits();
    clock.now += 2 * min;
    await x.d.checkWaits();
    assert.equal(typeof seen?.starting, 'number', 'the start was saved before the engine was asked');
    assert.equal(cancelled, false);
    assert.deepEqual(x.calls, ['radarr move 1']);
    assert.deepEqual(x.ended().map((e) => e.outcome), ['started']);
  });
});

test('at most fifty moves wait: one more is refused, and nothing is saved for it', async () => {
  const mem = new Map<string, unknown>();
  mem.set('disks.moveWaits', Array.from({ length: 50 }, (_, i) => ({ id: `w${i}`, kind: 'tv', ids: [1000 + i], titles: ['T'], to: 'fast', at: Date.now(), tv: 'Den TV', clearSince: null })));
  const x = await rig({ mem, plays: () => [film(1)] });
  await assert.rejects(() => x.d.move('movie', [1], 'fast'), /move_waits_full/);
  assert.equal(x.waits().length, 50);
  assert.deepEqual(x.calls, []);
});
