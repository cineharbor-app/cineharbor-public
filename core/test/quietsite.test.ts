// Stop everything, the short break and the disks' duty ask the list of private sites: a
// site's rules at the stop come from `duty().row` and `duty().stop`, built from what the stop hands in. Made-up sites only:
// this test names no real one, and holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { siteRow, owedRows, owing, packByNameOnly, QuietAll, HOLD, startAgainBy, stopLook, type QuietRow } from '../src/system/quietall.ts';
import { mending, settling } from '../src/engines/pause.ts';
import { duty, useSitesForTest } from '../src/sites/index.ts';
import { NO_DUTY, NO_STOP, type SeedDuty, type ShortTime, type Site, type StopDuty, type StopLook } from '../src/sites/site.ts';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const HOUR = 3_600_000;

/**
 * A made-up site whose torrents carry `word` in their tracker. Its rule: `hours` of seeding. Its short break: refuse
 * `refuse` when given, else keep `byIn` hours from now. `looks` collects what the stop handed its rules.
 */
function fake(id: string, word: string, o: { hours?: number; refuse?: 'unknown' | 'site'; byIn?: number; looks?: StopLook[]; noStop?: boolean } = {}): Site {
  const re = new RegExp(word, 'i');
  const minutes = (o.hours ?? 10) * 60;
  const mine = (t: { tracker?: string | null }) => re.test(t.tracker ?? '');
  const left = (t: { seeding_time: number }) => Math.max(0, Math.ceil(minutes - t.seeding_time / 60));
  const stop = (look: StopLook): StopDuty => {
    o.looks?.push(look);
    const owedRows = <R extends QuietRow>(list: R[]) => list.filter((t) => mine(t) && t.progress >= 1 && !look.NOT_SEEDING.test(t.state ?? '') && left(t) > 0);
    return {
      holdsAsCheck: (t) => mine(t) && (look.settling(t) || look.mending(t)),
      owedRows,
      owing: (list) => owedRows(list).map((t) => ({ name: t.name, minutesLeft: left(t) })).sort((a, b) => b.minutesLeft - a.minutesLeft),
      packByNameOnly: (t) => mine(t) && /pack/i.test(t.name),
      startAgainBy: (list, _m, now): ShortTime => {
        const checking = list.find((t) => mine(t) && look.settling(t));
        if (checking) return { not: 'settling', name: checking.name };
        if (!owedRows(list).length) return { by: null };
        if (o.refuse) return { not: o.refuse, name: owedRows(list)[0].name };
        return { by: now + (o.byIn ?? 10) * HOUR, name: owedRows(list)[0].name };
      },
    };
  };
  const own: SeedDuty = {
    ...NO_DUTY,
    // A row that names no tracker may be its own: owed in full (not known is owing).
    owed: (t) => ({ untilRatio: false, minutesLeft: mine(t) || !t.tracker ? left(t) : 0, seeded: t.seeding_time }),
    row: (t) => mine(t),
    ...(o.noStop ? {} : { stop }),
  };
  return {
    id,
    label: id.toUpperCase(),
    names: {},
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    fromSite: async (_q, t) => (t.tracker ? re.test(t.tracker) : null),
    remembered: () => undefined,
    duty: own,
  };
}

const row = (o: Partial<QuietRow> = {}): QuietRow => ({
  hash: 'h1', name: 'Some.Show.S01E01.1080p', tracker: 'https://tracker.alpha.example/announce', category: 'tv', state: 'uploading', progress: 1, ratio: 0.2,
  seeding_time: 3600, ratio_limit: 1, seeding_time_limit: 600, size: 1e9, total_size: 1e9, ...o,
});

function using<R>(list: readonly Site[], fn: () => R): R {
  const back = useSitesForTest(list);
  try {
    return fn();
  } finally {
    back();
  }
}
async function usingAsync<R>(list: readonly Site[], fn: () => Promise<R>): Promise<R> {
  const back = useSitesForTest(list);
  try {
    return await fn();
  } finally {
    back();
  }
}

test('with no private site, Stop everything owes nothing: no row is a site\'s, nothing is held for, the short break keeps no time', () => {
  using([], () => {
    const list = [row(), row({ hash: 'h2', name: 'Show.S01.Pack', state: 'checkingUP', progress: 0.5 })];
    assert.equal(siteRow(list[0]), false);
    assert.deepEqual(owedRows(list, null, NOW), []);
    assert.deepEqual(owing(list, null, NOW), []);
    assert.equal(packByNameOnly(list[1]), false);
    assert.deepEqual(startAgainBy(list, null, NOW), { by: null });
    assert.equal(duty().row, undefined);
    assert.equal(duty().stop, undefined);
  });
});

test("the stop hands a site's rules the pause's own settling and mending and its own patterns, the very objects", () => {
  const looks: StopLook[] = [];
  using([fake('alpha', 'alpha', { looks })], () => {
    owing([row()], null, NOW);
    assert.ok(looks.length >= 1);
    const look = looks[0];
    assert.equal(look, stopLook());
    assert.equal(look.settling, settling, 'the pause\'s settling itself, not a copy');
    assert.equal(look.mending, mending, 'the pause\'s mending itself, not a copy');
    assert.equal(look.NOT_SEEDING.source, '^(pausedUP|stoppedUP|error|missingFiles)$');
    assert.equal(look.STARTABLE.source, '^(pausedUP|stoppedUP)$');
    assert.deepEqual([look.SHORT_MARGIN_H, look.SHORT_MAX_H, look.SHORT_OFFER_MIN_H, look.READDED_SHARE, look.HOUR_MS], [12, 24, 3, 0.5, HOUR]);
    // Built once for the site's duty: a second ask hands nothing new.
    owing([row()], null, NOW);
    assert.equal(looks.length, 1);
  });
});

test("with one private site, Stop everything's answers are that site's own", () => {
  using([fake('alpha', 'alpha', { hours: 10, byIn: 7 })], () => {
    const mine = row({ name: 'alpha owes', seeding_time: 4 * 3600 });
    const pub = row({ hash: 'p', name: 'public', tracker: 'udp://open.example/announce' });
    assert.equal(siteRow(mine), true);
    assert.equal(siteRow(pub), false);
    assert.deepEqual(owing([mine, pub], null, NOW), [{ name: 'alpha owes', minutesLeft: 360 }]);
    assert.deepEqual(startAgainBy([mine, pub], null, NOW), { by: NOW + 7 * HOUR, name: 'alpha owes' });
    // A row of the site qBittorrent is checking: the site's rule, with the pause's settling, refuses the short break.
    assert.deepEqual(startAgainBy([{ ...mine, state: 'checkingUP' }], null, NOW), { not: 'settling', name: 'alpha owes' });
  });
});

test('with two private sites, Stop everything waits for what any of them is owed, and a short break promises only what every one can', () => {
  const alpha = fake('alpha', 'alpha', { hours: 10, byIn: 9 });
  const beta = fake('beta', 'beta', { hours: 20, byIn: 5 });
  const a = row({ hash: 'a', name: 'alpha owes', seeding_time: 4 * 3600 });
  const b = row({ hash: 'b', name: 'beta owes', tracker: 'https://tracker.beta.example/announce', seeding_time: 4 * 3600 });
  const pub = row({ hash: 'p', name: 'public', tracker: 'udp://open.example/announce' });
  for (const order of [[alpha, beta], [beta, alpha]]) {
    using(order, () => {
      assert.equal(siteRow(a), true);
      assert.equal(siteRow(b), true);
      assert.equal(siteRow(pub), false);
      assert.deepEqual(owedRows([pub, b, a], null, NOW).map((t) => t.hash), ['b', 'a'], "the list's own order");
      assert.deepEqual(owing([pub, a, b], null, NOW), [{ name: 'beta owes', minutesLeft: 960 }, { name: 'alpha owes', minutesLeft: 360 }]);
      // The earliest time any site gives.
      assert.deepEqual(startAgainBy([a, b, pub], null, NOW), { by: NOW + 5 * HOUR, name: 'beta owes' });
      assert.deepEqual(startAgainBy([a, pub], null, NOW), { by: NOW + 9 * HOUR, name: 'alpha owes' });
      assert.deepEqual(startAgainBy([pub], null, NOW), { by: null });
      // One site checking a torrent: no promise, whatever the other could give.
      assert.deepEqual(startAgainBy([{ ...a, state: 'checkingUP' }, b], null, NOW), { not: 'settling', name: 'alpha owes' });
    });
  }
  // A site that refuses wins over one that gives a time.
  using([fake('alpha', 'alpha', { byIn: 9 }), fake('beta', 'beta', { refuse: 'unknown' })], () => {
    assert.deepEqual(startAgainBy([a, b], null, NOW), { not: 'unknown', name: 'beta owes' });
  });
  // A site with no rules at the stop holds nothing; the other's still count.
  using([fake('alpha', 'alpha'), fake('beta', 'beta', { noStop: true })], () => {
    assert.deepEqual(owing([a, b], null, NOW).map((x) => x.name), ['alpha owes']);
    assert.equal(siteRow(b), true, 'still its row (the disks count it)');
  });
});

test('a torrent two sites both claim is owed the longest of their answers, once', () => {
  using([fake('alpha', 'shared', { hours: 10 }), fake('beta', 'shared', { hours: 30 })], () => {
    const both = row({ name: 'both', tracker: 'https://shared.example/announce', seeding_time: 0 });
    assert.deepEqual(owing([both], null, NOW), [{ name: 'both', minutesLeft: 1800 }]);
  });
});

test('no rules at the stop at all: the empty answer', () => {
  assert.deepEqual([NO_STOP.owing([row()]), NO_STOP.startAgainBy([row()], null, NOW), NO_STOP.holdsAsCheck(row({ state: 'checkingUP' }))], [[], { by: null }, false]);
  using([fake('alpha', 'alpha', { noStop: true })], () => {
    assert.deepEqual(owing([row()], null, NOW), []);
    assert.deepEqual(startAgainBy([row()], null, NOW), { by: null });
  });
});

/** A CineHarbor with fake engines, Plex and one library disk (the parts of quietall.test.ts's rig Stop everything needs). */
function rig(list: QuietRow[], o: { trackers?: Record<string, string[]>; trackersFail?: boolean } = {}) {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const env = { list, ready: true, holds: [] as string[], mounts: new Set(['/Volumes/Lib']), calls: [] as string[], plex: true };
  const stack = {
    status: async () => ({ phase: env.ready ? 'ready' : 'idle' }),
    holds: () => [...env.holds],
    hold: async (r: string) => {
      env.holds.push(r);
      env.calls.push(`hold ${r}`);
      env.ready = false;
    },
    release: async (r: string) => {
      env.holds = env.holds.filter((h) => h !== r);
      env.ready = true;
    },
    engines: () => ({
      qbit: {
        torrents: async () => env.list.map((x) => ({ ...x })),
        trackers: async (hash: string) => {
          env.calls.push(`trackers ${hash}`);
          if (o.trackersFail) throw new Error('timeout');
          return o.trackers?.[hash] ?? [];
        },
        setPreferences: async (p: { add_stopped_enabled?: boolean }) => void env.calls.push(p.add_stopped_enabled ? 'pause' : 'resume'),
        stopTorrents: async () => {},
        startTorrents: async () => {},
        files: async () => {
          throw new Error('timeout');
        },
      },
      prowlarr: { get: async () => [], put: async () => {}, post: async () => {} },
    }),
  };
  const settings = { get: () => ({ libraryRoot: '/Volumes/Lib/CineHarbor', libraryDisks: [] }) };
  const q = new QuietAll(stack as never, settings as never, state as never, () => {}, () => null);
  q.notify = () => {};
  Object.assign(q as unknown as Record<string, unknown>, {
    plexRunning: async () => env.plex,
    quitPlex: async () => ((env.plex = false), true),
    startPlex: async () => void (env.plex = true),
    mounted: (p: string) => [...env.mounts].some((m) => p === m || p.startsWith(`${m}/`)),
    disks: async () => [...env.mounts].map((mountPoint) => ({ mountPoint, external: true })),
    uuidAt: async () => null,
    limits: { hold: 10_000, disks: 10_000, release: 10_000 },
    ejectDisk: async (m: string) => {
      env.calls.push(`eject ${m}`);
      env.mounts.delete(m);
    },
  });
  return { q, env };
}

test('with no private site, "Stop everything" begins at once: nothing is owed, whatever a tracker is called', async () => {
  await usingAsync([], async () => {
    const { q, env } = rig([row({ name: 'would owe on a site', seeding_time: 0 })]);
    await q.start();
    await q.tick();
    assert.equal(q.get().phase, 'stopped');
    assert.deepEqual(env.calls, ['pause', `hold ${HOLD}`, 'eject /Volumes/Lib']);
  });
});

test("with a private site, Stop everything waits for its torrent, found by its own trackers when the row names none", async () => {
  await usingAsync([fake('alpha', 'alpha', { hours: 10 })], async () => {
    const { q, env } = rig([row({ hash: 'a', name: 'alpha, tracker away', tracker: '', seeding_time: 0 }), row({ hash: 'p', name: 'public, tracker away', tracker: '' })], {
      trackers: { a: ['** [DHT] **', 'https://tracker.alpha.example/announce?key=x'], p: ['udp://open.example:1337/announce'] },
    });
    await q.start();
    await q.tick();
    assert.equal(q.get().phase, 'waiting', 'not stopped: the site\'s torrent still owes seeding');
    assert.deepEqual((await q.status()).owing, [{ name: 'alpha, tracker away', minutesLeft: 600 }]);
    assert.ok(!env.calls.some((c) => c.startsWith('hold')));
  });
});

test('a torrent whose site cannot be told (its trackers do not answer) holds the stop, with one site or several: never counted free', async () => {
  for (const list of [[fake('alpha', 'alpha')], [fake('alpha', 'alpha'), fake('beta', 'beta')]]) {
    await usingAsync(list, async () => {
      const { q, env } = rig([row({ hash: 'u', name: 'unknown', tracker: '', seeding_time: 0 })], { trackersFail: true });
      await q.start();
      await q.tick();
      await q.tick();
      assert.equal(q.get().phase, 'waiting');
      assert.ok(!env.calls.some((c) => c.startsWith('hold')), 'the engines are not stopped');
    });
  }
});

test("the disks' duty counts a row whose tracker is not named as a site's, owing the most careful answer of the sites", () => {
  using([fake('alpha', 'alpha', { hours: 10 }), fake('beta', 'beta', { hours: 30 })], () => {
    const nameless = row({ tracker: '', seeding_time: 0 });
    // As LibraryDisks reads a row (librarydisks.ts): private when no tracker is named or a site says so.
    const isPrivate = (t: QuietRow) => !t.tracker || duty().row?.(t) === true;
    assert.equal(isPrivate(nameless), true);
    assert.equal(isPrivate(row({ tracker: 'udp://open.example/announce' })), false);
    assert.equal(duty().owed(nameless).minutesLeft, 1800, "the longer of the two sites' rules");
    assert.equal(duty().owed(row({ tracker: 'https://tracker.alpha.example/announce', seeding_time: 0 })).minutesLeft, 600, 'its own site alone');
  });
});
