// Home in its states: the queue, pauses, engines that do not run, a library copy, home out of reach.
import { drop, reply } from '../mocks.mjs';
import { blockedPackQueue, busyQueue, keptPackQueue, placeCountFixture, placeProposalFixture, download, noQueue, unclearPackProposal, unclearPackQueue, verdictQueue } from '../fixtures/library.mjs';
import { disks, healthCalm, mainDisk, updateStatus, viewing, watching } from '../fixtures/base.mjs';
import { SITE_TAG } from '../fixtures/sites.mjs';

// Paused: every unfinished torrent is stopped in qBittorrent, so none reads "stalled with no seeder" (no verdict).
const stillQueue = () => {
  const q = busyQueue();
  return { ...q, downloadSpeed: 0, items: q.items.map((i) => (i.progress < 1 ? { ...i, speed: 0, timeleft: null, verdict: undefined } : i)) };
};
// Slowed for a viewing: the whole queue under 2 MB/s, and the stalled movie has sources (it is slow, not dead).
const slowedQueue = () => {
  const q = busyQueue();
  // Each running download's share of the 1.9 MB/s in force (the queue's own speeds are those of a free line).
  const sum = q.items.reduce((n, i) => n + i.speed, 0);
  const speed = 1.9 * 1024 ** 2;
  return { ...q, downloadSpeed: speed, uploadSpeed: 498e3, items: q.items.map((i) => ({ ...i, speed: Math.round((i.speed / sum) * speed), ...(i.id === 'movie-2' && { seeds: 5, verdict: undefined }) })) };
};
/** Two jobs tapped during the viewing (GET /api/viewing `waiting`): Organize's Apply and moving the shows to the second disk. */
export const twoWaiting = (now) => [
  { id: '1731265331000', job: 'organize', at: new Date(now - 20 * 60e3).toISOString() },
  { id: '1731265392000', job: 'move', at: new Date(now - 12 * 60e3).toISOString(), kind: 'tv', n: 4, to: 'fast-ssd', ids: [3001, 3002, 3003, 3004] },
];
/**
 * A line of one of the two certain disk signs, as Core's health answer carries it (core/src/system/disksigns.ts
 * `signItems`): the key is the volume's key16 and the class, the names are the disks' names as Finder shows them.
 */
export const diskSign = (now, o = {}) => ({
  id: 'diskSign',
  level: 'warn',
  params: { key: 'a1b2c3d4e5f60718:surface', sign: 'media', disk: 'Main', n: 1, first: new Date(now - 26 * 3600e3).toISOString(), last: new Date(now - 26 * 3600e3).toISOString(), ...o },
});
const pausedHealth = () => [...healthCalm(), { id: 'paused', level: 'info' }];
/** A short break's time as Core gives it: on the half hour below (core/src/system/quietall.ts startAgainBy). */
export const halfHour = (ms) => Math.floor(ms / 1_800_000) * 1_800_000;
const heldNow = () => ({
  '/api/activity': noQueue('held'),
  '/api/health/summary': [...engines('info', { phase: 'idle', held: 'stop_everything' }), { id: 'paused', level: 'info' }],
  '/api/vpn/status': { enabled: true, connected: false },
  '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true, allStopped: true },
});
/** A library copy (GET /api/library-move, core/src/system/migrate.ts status()). */
export const copy = (now, o = {}) => ({
  phase: 'copying', sourceName: 'Library Disk', targetName: 'New Disk 20TB', totalBytes: 9.1e12, copiedBytes: 3.9e12, rateBps: 142e6,
  startedAt: new Date(now - 8 * 3600e3).toISOString(), pass: 1,
  current: { name: 'Library Disk', mount: '/Volumes/Library Disk', fsType: 'apfs', usedBytes: 9.1e12, hardlinks: true }, targets: [], ...o,
});
const engines = (level, params) => [{ id: 'engines', level, params }, ...healthCalm().filter((i) => !['engines', 'vpn', 'port'].includes(i.id))];


/**
 * Sources gone (the owner's report of Nov 20): the film with no seeder, two more episodes of one show and the
 * whole-show pack stalled at a fixed percent; the total speed 0.2 MB/s with no limit and nobody watching. Core's view of
 * them (GET /api/downloads/stuck, core/src/engines/stuck.ts stuckView): four without a source. Two get a search from the
 * button; one is already being replaced by another version and the pack is one CineHarbor fetches itself, so the
 * question says "2 of the 4" and why (the owner, Nov 23: the card said 16 and the question 15). The last automatic look
 * an hour ago saved one search. `slowUnder`: the speed under which the speed line may say why it is slow (1 MB/s).
 */
const stuckQueue = ({ speed = 0.2 * 1024 ** 2 } = {}) => {
  const q = busyQueue();
  const ep = q.items.find((i) => i.id === 'tv-12');
  const more = [7, 8].map((n) => ({ ...ep, id: `tv-2${n}`, queueId: 20 + n, episodeId: 2000 + n, hash: `${n}${n}deadbeef`.repeat(4), subtitle: `S02E0${n}`, release: `Kibbutz.Summer.S02E0${n}.HEBREW.1080p.WEB-DL.AAC2.0.H.264-GRP`, status: 'downloading', progress: 0.3 + n / 100, speed: 0, seeds: 0, position: 5 + n, verdict: { note: 'noSources' } }));
  // The fast state: sources came back for the 4K film, and the rest are as they were.
  const fast = speed > 1024 ** 2;
  const items = q.items.map((i) => {
    if (i.queueId === -1) return { ...i, speed: 0, seeds: 0, timeleft: null, verdict: { note: 'noSourcesPrivate' } };
    if (i.id === 'movie-1' && fast) return { ...i, speed: speed - 0.1 * 1024 ** 2, timeleft: '00:01:44' };
    return i.progress < 1 && i.id !== 'movie-2' ? { ...i, speed: Math.round(i.speed / 40) } : i;
  });
  return { ...q, downloadSpeed: speed, items: [...items, ...more] };
};
export const stuckView = (now, q = stuckQueue()) => {
  const film = q.items.find((i) => i.id === 'movie-2');
  const eps = q.items.filter((i) => /^tv-2[78]$/.test(i.id));
  const pack = q.items.find((i) => i.queueId === -1);
  // Each row as Core's last look saw it: how far it got, its size, and when its own automatic search is due.
  const seen = (i) => ({ progress: i.progress, ...(i.size ? { size: i.size } : {}) });
  return {
    count: 4,
    rows: [
      // Three days since its last gain, 47 hours of them trying (the clock stands still while paused or slowed): an hour
      // short of its two days, so the pass after that (`autoInMs`) is the first automatic search.
      { hash: film.hash, since: now - 3 * 86_400_000 - 3_600_000, triedMs: 47 * 3_600_000, long: false, ...seen(film), autoInMs: 2 * 3_600_000 },
      { hash: eps[0].hash, since: now - 5 * 3_600_000, triedMs: 5 * 3_600_000, long: false, ...seen(eps[0]), autoInMs: 20 * 3_600_000 },
      { hash: eps[1].hash, since: now - 4 * 86_400_000, triedMs: 90 * 3_600_000, long: true, ...seen(eps[1]), autoInMs: null, job: 'trying', left: 'job' },
      { hash: pack.hash, since: now - 2 * 86_400_000, triedMs: 40 * 3_600_000, long: false, ...seen(pack), autoInMs: null, left: 'pack' },
    ],
    searchable: 2,
    left: { job: 1, pack: 1 },
    jobs: 1,
    slowUnder: 1024 ** 2,
    lastPass: { at: now - 3_600_000, by: 'auto', looked: 3, queued: 1 },
    autoInMs: 2 * 3_600_000,
    replaced: 0,
  };
};
/** The owner's Home of Nov 23 in small: nothing has waited long enough, so the last look saved no search; the first is due in 17 hours. */
const stuckNotDue = (now) => {
  const v = stuckView(now);
  const rows = v.rows.map(({ job, left, ...r }) => ({ ...r, since: now - 31 * 3_600_000, triedMs: 31 * 3_600_000, long: false, autoInMs: left === 'pack' ? null : 17 * 3_600_000, ...(left === 'pack' ? { left } : {}) }));
  return { ...v, rows, searchable: 3, left: { pack: 1 }, jobs: 0, lastPass: { at: now - 3_600_000, by: 'auto', looked: 3, queued: 0 }, autoInMs: 17 * 3_600_000 };
};
/**
 * The owner's three kinds in one list: the film gets a search (its own button, due by itself in 2 hours), the episode is
 * in a search already, and a private site's torrent, taken by CineHarbor itself, that Home has no card for (named as the download
 * program names it) stays as it is. One searchable: no button for all.
 */
const stuckThree = (now) => {
  const v = stuckView(now);
  const kept = { hash: 'ab'.repeat(20), since: now - 2 * 86_400_000, triedMs: 30 * 3_600_000, long: false, progress: 0.18, size: 7.4e9, name: 'Made.Up.Show.S03.1080p.WEB-DL.H.264-GRP', autoInMs: null, left: 'kept' };
  const ep = { ...v.rows[1], job: 'search', left: 'job', autoInMs: null };
  return { ...v, count: 3, rows: [v.rows[0], ep, kept], searchable: 1, left: { job: 1, kept: 1 }, jobs: 1 };
};
/**
 * The stuck limit (core/src/engines/stucklimit.ts) keeps two of the four stopped to wait their turn: their rows say so
 * (their clocks run on, so their automatic searches stay due as before), and the card's second line says how many wait and how many
 * may look at once.
 */
const stuckTurns = (now) => {
  const v = stuckView(now);
  const rows = v.rows.map((r, n) => (n < 2 ? { ...r, turn: true } : r));
  return { ...v, rows, turns: 2, turnMost: 30 };
};
/** Six hours have not passed since the owner's tap and the searches found nothing better: no button, and the card says why. */
const stuckTapped = (now) => {
  const v = stuckNotDue(now);
  return { ...v, rows: v.rows.map((r) => (r.left ? r : { ...r, left: 'tapped' })), searchable: 0, left: { tapped: 3, pack: 1 }, lastPass: { at: now - 2 * 3_600_000, by: 'owner', looked: 4, queued: 3 } };
};

export default [

  { name: 'home/calm', description: 'Nothing downloading, everything works', route: '/', overrides: {} },
  {
    name: 'home/library-space',
    description: 'Room in the library: a bar for all disks together, then one per disk (main first; one nearly full, one not connected)',
    route: '/',
    overrides: {
      '/api/library-disks': disks({ disks: [
        mainDisk({ sizeBytes: 24e12, freeBytes: 6.5e12 }),
        mainDisk({ slug: 'second', name: 'Second Disk', root: '/Volumes/Second Disk/CineHarbor', main: false, sizeBytes: 24e12, freeBytes: 23.1e12, movies: 12, shows: 3, itemsBytes: 0.8e12 }),
        mainDisk({ slug: 'fast', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, sizeBytes: 4e12, freeBytes: 0.15e12, movies: 80, shows: 2, itemsBytes: 3.8e12 }),
        mainDisk({ slug: 'old', name: 'Old Disk', root: '/Volumes/Old Disk/CineHarbor', main: false, mounted: false, sizeBytes: 0, freeBytes: 0, movies: 0, shows: 0, itemsBytes: 0 }),
      ] }),
    },
  },
  {
    name: 'home/library-space-open',
    description: 'Room in the library opened by a tap: a bar for all disks together, then one per disk (main first; one nearly full, one not connected)',
    route: '/',
    steps: [{ click: 'space.title', in: '[data-library-space]' }],
    overrides: {
      '/api/library-disks': disks({ disks: [
        mainDisk({ sizeBytes: 24e12, freeBytes: 6.5e12 }),
        mainDisk({ slug: 'second', name: 'Second Disk', root: '/Volumes/Second Disk/CineHarbor', main: false, sizeBytes: 24e12, freeBytes: 23.1e12, movies: 12, shows: 3, itemsBytes: 0.8e12 }),
        mainDisk({ slug: 'fast', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, sizeBytes: 4e12, freeBytes: 0.15e12, movies: 80, shows: 2, itemsBytes: 3.8e12 }),
        mainDisk({ slug: 'old', name: 'Old Disk', root: '/Volumes/Old Disk/CineHarbor', main: false, mounted: false, sizeBytes: 0, freeBytes: 0, movies: 0, shows: 0, itemsBytes: 0 }),
      ] }),
    },
  },
  {
    name: 'home/disk-sign-media',
    description: 'The Mac reported once that a place on the library disk could not be read: one line, with "I saw it"',
    route: '/',
    overrides: (ctx) => ({ '/api/health/summary': [...healthCalm(), diskSign(ctx.now)] }),
  },
  {
    name: 'home/disk-sign-damage-two',
    description: 'Two disks with a line each: damage in the list of files of the second disk (three reports) and a bad place on Main',
    route: '/',
    overrides: (ctx) => ({
      '/api/health/summary': [
        ...healthCalm(),
        diskSign(ctx.now),
        diskSign(ctx.now, { key: '0f1e2d3c4b5a6978:structure', sign: 'damage', disk: 'Second Disk', n: 3, first: new Date(ctx.now - 3 * 86400e3).toISOString(), last: new Date(ctx.now - 5 * 3600e3).toISOString() }),
      ],
    }),
  },
  {
    name: 'home/disk-sign-damage-back',
    description: 'A damage line on a disk connected again since, and one on one of two disks of the same name (a copy and its source)',
    route: '/',
    overrides: (ctx) => ({
      '/api/health/summary': [
        ...healthCalm(),
        diskSign(ctx.now, { key: '0f1e2d3c4b5a6978:structure', sign: 'damageBack', disk: 'Second Disk', first: new Date(ctx.now - 2 * 86400e3).toISOString(), last: new Date(ctx.now - 2 * 86400e3).toISOString(), again: new Date(ctx.now - 86400e3).toISOString() }),
        diskSign(ctx.now, { key: '9a8b7c6d5e4f3021:structure', sign: 'damageEither', disk: 'Main', other: 'Main', n: 2, first: new Date(ctx.now - 4 * 86400e3).toISOString(), last: new Date(ctx.now - 3 * 3600e3).toISOString() }),
      ],
    }),
  },
  // Translations into Hebrew asked from here, as GET /api/subtitles/translations answers (routes/subtitles.ts): the
  // one with the engine first, then those waiting in CineHarbor's line in the order asked, then the ended ones.
  ...[
    ['home/translations', 'The subtitles line: four translations in the line (one running at 40%), said in one sentence', []],
    ['home/translations-open', 'The subtitles line tapped open: each title with its state, the ended ones of the last day too', [{ click: 'subs.queue.inProgress' }]],
  ].map(([name, description, steps]) => ({
    name,
    description,
    route: '/',
    overrides: ({ now }) => {
      const row = (id, title, state, o = {}) => ({ key: `movie:${id}`, kind: 'movie', id, title, page: `/movies/${id}`, state, progress: null, reason: null, words: null, codec: null, askedAt: now - 20 * 60e3, endedAt: null, ...o });
      return {
        '/api/subtitles/translations': [
          row(7, 'The Salt Road', 'running', { progress: 40 }),
          { ...row(3001, 'The Lighthouse Keepers · Season 3, episode 1', 'waiting'), key: 'episode:3001', kind: 'episode', page: '/tv/42' },
          row(12, 'Northern Lights Over the Long Quiet Harbour', 'waiting'),
          row(13, 'Paper Lantern', 'waiting'),
          row(14, 'The Glass Orchard', 'done', { endedAt: now - 3 * 3600e3 }),
          row(15, 'Amber Coast', 'failed', { reason: 'source_unreadable', codec: 'mov_text', words: 'Failed to extract an unsupported embedded subtitles codec mov_text', endedAt: now - 5 * 3600e3 }),
        ],
      };
    },
    steps,
  })),
  // A reading of a film's built-in English picture subtitles (no translation yet: asked by a tap): Home says its step and
  // its percent, also while the subtitles are taken out of the film.
  ...[
    ['home/translations-reading', 'The subtitles line while a film’s built-in English subtitles are taken out of it: the step and 42%', []],
    ['home/translations-reading-open', 'The same line tapped open: the row with its step and percent', [{ clickText: 'The Salt Road' }]],
  ].map(([name, description, steps]) => ({
    name,
    description,
    route: '/',
    steps,
    overrides: ({ now }) => ({
      '/api/subtitles/translations': [{ key: 'movie:7', kind: 'movie', id: 7, title: 'The Salt Road', page: '/movies/7', state: 'reading', progress: 42, step: 'extract', reason: null, words: null, codec: null, askedAt: now - 11 * 60e3, endedAt: null }],
    }),
  })),
  // Home's line after a single translation whose re-time to the sound is owed, then running (U12): the line stays with
  // that sentence; once the re-time ends it goes as before.
  ...[
    ['home/translations-retime-owed', 'The subtitles line after a single translation whose re-time to the sound waits its turn', { state: 'owed', end: null, ms: null, progress: null }, []],
    ['home/translations-retime-running', 'The subtitles line after a single translation whose re-time to the sound runs', { state: 'running', end: null, ms: null, progress: 30 }, []],
    ['home/translations-retime-running-open', 'The same line tapped open: the row says Done and that the re-time runs', { state: 'running', end: null, ms: null, progress: 30 }, [{ click: 'subs.timing.retiming' }]],
  ].map(([name, description, retime, steps]) => ({
    name,
    description,
    route: '/',
    steps,
    overrides: ({ now }) => ({
      '/api/subtitles/translations': [{ key: 'movie:7', kind: 'movie', id: 7, title: 'The Salt Road', page: '/movies/7', state: 'done', progress: null, reason: null, words: null, codec: null, askedAt: now - 30 * 60e3, endedAt: now - 5 * 60e3, out: false, retime }],
    }),
  })),
  // Home's line in its other forms: one translation starting, one waiting in the line, three in the line (closed and
  // open), and subtitles stopped on purpose (the list route then says 'paused' with the reason for every entry not ended).
  ...[
    ['home/translations-starting', 'The subtitles line while the only translation is starting', ['starting']],
    ['home/translations-queued', 'The subtitles line while the only translation waits in the line', ['waiting']],
    ['home/translations-three', 'The subtitles line with three translations in the line: one starting, two waiting', ['starting', 'waiting', 'waiting']],
    ['home/translations-three-open', 'The same line tapped open: each row with its own word', ['starting', 'waiting', 'waiting'], [{ click: 'subs.queue.inProgress' }]],
    ['home/translations-paused', 'The subtitles line while subtitles are stopped on purpose (a library copy) and a translation waits', ['paused']],
    ['home/translations-paused-open', 'The same line tapped open: the row says it waits because subtitles are stopped, and that it starts by itself when the copy ends', ['paused'], [{ click: 'subs.queue.paused' }]],
  ].map(([name, description, states, steps]) => ({
    name,
    description,
    route: '/',
    steps,
    overrides: ({ now }) => ({
      '/api/subtitles/translations': states.map((state, i) => ({
        key: `movie:${20 + i}`,
        kind: 'movie',
        id: 20 + i,
        title: ['The Salt Road', 'Northern Lights Over the Long Quiet Harbour', 'Paper Lantern'][i],
        page: `/movies/${20 + i}`,
        state,
        progress: null,
        reason: state === 'paused' ? 'subtitles_paused_copy' : null,
        words: null,
        codec: null,
        askedAt: now - (5 - i) * 60e3,
        endedAt: null,
      })),
    }),
  })),
  {
    name: 'home/season-packs-one-show',
    description: 'Two season packs of one show from a private site, each taken for only what is missing (Dec 10: both read "Whole-show pack"): each card names its own season first ("Season 2 pack", "Season 3 pack"), and the slow one says its time left in days',
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        const pack = q.items.find((i) => i.queueId === -1);
        const MB = 1024 ** 2;
        // As Core sends them (routes/library.ts): the seasons from each release's name, the time left as "d.hh:mm:ss".
        const season = (n, c, o) => ({ ...pack, id: `pack-${c.repeat(40)}`, hash: c.repeat(40), packSeasons: [n], release: `Harbor.Lights.S0${n}.HEBREW.1080p.WEB-DL.AAC2.0.H.264-${SITE_TAG}`, ...o });
        return {
          ...q,
          items: [
            season(2, '2e', { progress: 0.07, size: 92 * 1024 ** 3, speed: 75 * 1024, seeds: 1, position: 5, timeleft: '14.03:12:40' }),
            season(3, '3e', { progress: 0.41, size: 38 * 1024 ** 3, speed: 1.4 * MB, seeds: 7, position: 6, timeleft: '04:31:05' }),
            ...q.items.filter((i) => i.queueId !== -1),
          ],
        };
      })(),
    },
  },
  {
    name: 'home/pack-days-left',
    description: 'A pack of seasons 1–3 taken for season 2 only, slow: "Pack of seasons 1–3 · Only season 2", and "1 day 5 h left" (no longer the clock of the last day alone)',
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.map((i) => (i.queueId === -1 ? { ...i, seriesPack: 'season:2', timeleft: '1.05:20:00' } : i.id === 'movie-1' ? { ...i, timeleft: '3.00:10:00' } : i)) };
      })(),
    },
  },
  {
    name: 'home/season-wait',
    description: "An episode downloading that a season's waiting OK waits for: its card says, calmly, that 3 files of the show wait for it and go by themselves if nothing changed",
    route: '/',
    overrides: { '/api/activity': (() => { const q = busyQueue(); return { ...q, items: q.items.map((i) => (i.id === 'tv-11' ? { ...i, verdict: undefined, seasonWait: 3 } : i)) }; })() },
  },
  {
    name: 'home/paused',
    description: 'Downloads paused by the owner (seeding goes on)',
    route: '/',
    overrides: { '/api/activity': stillQueue(), '/api/downloads/paused': { paused: true }, '/api/health/summary': pausedHealth() },
  },
  {
    name: 'home/stop-everything-engines-not-ready',
    description: '"Stop everything" in its first minute while the engines are not up: the card says it waits for the engines, not "up to a minute"',
    route: '/',
    overrides: {
      // As Core answers then (quietall.ts status): no torrent list, so nothing owed is known, and blocked.
      '/api/activity': noQueue('starting'),
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true },
      '/api/health/summary': [...engines('info', { phase: 'starting' }), { id: 'paused', level: 'info' }],
      '/api/vpn/status': { enabled: true, connected: false },
      '/api/quiet-all': { phase: 'waiting', owing: [], working: false, guardFirst: true, blocked: 'engines_not_ready' },
    },
  },
  {
    name: 'home/stop-everything-stopping',
    description: '"Stop everything" is stopping the engines and Plex and ejecting the disks: do not unplug yet',
    route: '/',
    overrides: {
      '/api/activity': noQueue('held'),
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true },
      '/api/health/summary': [...engines('info', { phase: 'idle', held: 'stop_everything' }), { id: 'paused', level: 'info' }],
      '/api/vpn/status': { enabled: true, connected: false },
      '/api/quiet-all': { phase: 'stopping', owing: [], working: true },
    },
  },
  {
    name: 'home/stop-everything-stopped-partly',
    description: 'Everything is stopped, but the Mac did not eject one disk: amber, do not unplug that one',
    route: '/',
    overrides: {
      '/api/activity': noQueue('held'),
      '/api/health/summary': [...engines('info', { phase: 'idle', held: 'stop_everything' }), { id: 'paused', level: 'info' }],
      '/api/vpn/status': { enabled: true, connected: false },
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true, allStopped: true },
      '/api/quiet-all': { phase: 'stopped', owing: [], working: false, ejected: ['/Volumes/Library Disk'], notEjected: ['/Volumes/Fast SSD'], connected: ['/Volumes/Fast SSD'] },
    },
  },
  {
    name: 'home/stop-everything-starting',
    description: '"Start everything again" was tapped: Plex and the engines are coming up',
    route: '/',
    overrides: {
      '/api/activity': noQueue('starting'),
      '/api/health/summary': [...engines('info', { phase: 'starting' }), { id: 'paused', level: 'info' }],
      '/api/vpn/status': { enabled: true, connected: false },
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true },
      '/api/quiet-all': { phase: 'starting', owing: [], working: true },
    },
  },
  {
    name: 'home/stop-everything-start-failed',
    description: 'The engines did not come up after "Start everything again": red, CineHarbor keeps trying',
    route: '/',
    overrides: {
      '/api/activity': noQueue('down'),
      '/api/health/summary': engines('error', { phase: 'error' }),
      '/api/vpn/status': { enabled: true, connected: false },
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true },
      '/api/quiet-all': { phase: 'starting', owing: [], working: false, blocked: 'engines_error' },
    },
  },
  {
    name: 'home/stop-waiting-list-not-whole',
    description: 'The ordinary stop waits on an empty torrent list while the seeding guard listed torrents lately: up to 10 minutes, and why',
    route: '/',
    overrides: ({ now }) => ({
      '/api/activity': stillQueue(),
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true },
      '/api/health/summary': pausedHealth(),
      '/api/quiet-all': { phase: 'waiting', owing: [], working: false, reminder: true, at: now - 4 * 60e3, phaseAt: now - 4 * 60e3, emptySince: now - 3 * 60e3, listNotWhole: true, short: { not: 'checking' } },
    }),
  },
  {
    name: 'home/stop-cancel-after-wait-turnback',
    description: 'A short break turned back to the ordinary wait, then the wait cancelled (as an older Core still sends it, with the turned-back reason kept): the cancel says it is cancelling, nothing says the stop goes on waiting',
    route: '/',
    overrides: ({ now }) => ({
      '/api/activity': stillQueue(),
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true },
      '/api/health/summary': pausedHealth(),
      '/api/quiet-all': { phase: 'starting', cancelled: true, owing: [], working: false, reminder: true, at: now - 30 * 60e3, phaseAt: now - 10e3, turnedBack: { code: 'tight', fromWait: true, at: now - 5 * 60e3, told: true } },
    }),
  },
  {
    name: 'home/confirm-cancel-download',
    description: 'Cancel on a download: the question names it and says what was downloaded is deleted; "Keep" has the focus',
    route: '/',
    fullPage: false,
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.filter((i) => i.id === 'tv-11') };
      })(),
    },
    steps: [{ click: 'queue.cancel' }, { wait: 300 }],
  },
  {
    name: 'home/confirm-cancel-show',
    description: '"Cancel all" on a show of four downloads: the question says how many and that what was downloaded is deleted; "Keep" has the focus',
    route: '/',
    fullPage: false,
    overrides: {
      // Four episodes of one show, each its own torrent: Home draws them as one card (groupShows, four or more).
      '/api/activity': (() => {
        const q = busyQueue();
        const ep = q.items.find((i) => i.id === 'tv-11');
        const items = [5, 6, 7, 8].map((n, k) => ({ ...ep, id: `tv-1${n}`, queueId: 10 + n, episodeId: 3000 + n, hash: `${n}${n}c0ffee12`.repeat(5), subtitle: `S03E0${n}`, release: `The.Lighthouse.Keepers.S03E0${n}.1080p.WEB-DL.DDP5.1.H.264-GRP`, position: k + 1 }));
        return { ...q, items };
      })(),
    },
    steps: [{ click: 'home.cancelShow' }, { wait: 300 }],
  },
  // --- "Needs your decision" with the decision itself: "Add to the library" (core/src/engines/manualimport.ts).
  {
    name: 'home/add-to-library',
    description: 'A whole-season pack the shows engine would not import: its cards say what happened and offer "Add to the library"; the sheet shows each file and its episode, one file unclear with a pick',
    route: '/',
    overrides: { '/api/activity': unclearPackQueue(), '/api/import/proposal': unclearPackProposal() },
    steps: [{ click: 'manualImport.button' }, { waitFor: 'manualImport.intro' }],
  },
  {
    name: 'home/add-to-library-unclear',
    description: 'The sheet with three files: one matched, one whose name says no episode (a pick, the OK waits), one the engine refuses (shown with its reason, not added)',
    route: '/',
    overrides: {
      '/api/activity': unclearPackQueue(),
      '/api/import/proposal': (() => {
        const a = unclearPackProposal();
        const [first, , , , , , second, finale] = a.proposal.files;
        return { ...a, proposal: { ...a.proposal, files: [first, finale, { ...second, refused: 'Not an upgrade for existing episode file(s). Existing quality: WEBDL-2160p' }] } };
      })(),
    },
    steps: [{ click: 'manualImport.button' }, { waitFor: 'manualImport.intro' }],
  },
  {
    name: 'home/add-to-library-cards',
    description: 'The same pack before the tap: the amber sentence and the "Add to the library" button on each card',
    route: '/',
    overrides: { '/api/activity': unclearPackQueue() },
  },
  {
    name: 'home/add-to-library-sent',
    description: 'A moment after "Add to the library": the cards say it is being added (word "Importing"), with no button',
    route: '/',
    overrides: { '/api/activity': unclearPackQueue({ adding: true }) },
  },
  {
    name: 'home/add-to-library-not-added',
    description: 'Asked, and the engine did not add it (its time over, the download still waiting): the cards say so in amber, with "Add to the library" offered again',
    route: '/',
    overrides: { '/api/activity': unclearPackQueue({ notAdded: true }) },
  },
  {
    name: 'home/pack-misnumbered',
    description: 'A season pack that counts a two-part episode as one: the amber line names the episode that is only in the pack (S02E11) and says to keep the download',
    route: '/',
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', episodes: [{ season: 2, number: 11, title: 'Part 11' }] }) },
  },
  {
    name: 'home/pack-left',
    description: 'A whole-show pack kept after an import that left episodes out (Dec 3): the amber line names how many are still not in the library and the first six (S02E02 …), says its files are on the disk; "Bring them from the download" beside "Cancel download"',
    route: '/',
    overrides: { '/api/activity': keptPackQueue({ need: 'packUnchecked', left: 46, episodes: [{ season: 2, number: 2, title: '' }, { season: 2, number: 6, title: '' }, { season: 2, number: 13, title: '' }, { season: 3, number: 2, title: '' }, { season: 3, number: 5, title: '' }, { season: 4, number: 8, title: '' }, { season: 4, number: 12, title: '' }, { season: 6, number: 9, title: '' }] }) },
  },
  {
    name: 'home/pack-left-tried',
    description: 'The same pack after its bring from the download ended with episodes still out: the line says it did not work and that the show\'s page says why for each',
    route: '/',
    overrides: { '/api/activity': keptPackQueue({ need: 'packUnchecked', left: 6, tried: true, episodes: [{ season: 2, number: 2, title: '' }, { season: 2, number: 6, title: '' }, { season: 2, number: 13, title: '' }, { season: 3, number: 2, title: '' }, { season: 3, number: 5, title: '' }, { season: 4, number: 8, title: '' }, { season: 4, number: 12, title: '' }, { season: 6, number: 9, title: '' }].slice(0, 6) }) },
  },
  {
    name: 'home/pack-bringing',
    description: 'The same pack while its left-out episodes are being brought from the download by themselves: a calm line, the status "Waiting", no "Bring them" button',
    route: '/',
    overrides: { '/api/activity': keptPackQueue({ note: 'packBringing', count: 46 }) },
  },
  {
    name: 'home/pack-named-in',
    description: 'A kept pack whose every named episode is in the library: the line says so and how many of its videos name no episode',
    route: '/',
    overrides: { '/api/activity': keptPackQueue({ need: 'packUnchecked', left: 0, unnamed: 12 }) },
  },
  {
    name: 'home/place-by-title',
    description: 'The sheet of "Put each file in its own episode" on that pack: the two misnumbered files go to the episodes their titles name, each saying what it replaces (the next episode); the rest already in place; one whose name matches no episode, not sent; the engine\'s words under each',
    route: '/',
    overrides: {
      '/api/activity': blockedPackQueue({ need: 'packNumbering', episodes: [{ season: 2, number: 11, title: 'Part 11' }] }),
      '/api/import/place': placeProposalFixture(),
    },
    steps: [{ click: 'place.button' }, { waitFor: 'place.intro' }],
  },
  {
    name: 'home/place-by-title-plex-right',
    description: 'The same sheet when Plex already shows each of those files as its own episode: the season is held back whole, with the line that moving them would put Plex out of step, and nothing to send',
    route: '/',
    overrides: {
      '/api/activity': blockedPackQueue({ need: 'packNumbering', episodes: [{ season: 2, number: 11, title: 'Part 11' }] }),
      '/api/import/place': placeProposalFixture({ plexHeld: true }),
    },
    steps: [{ click: 'place.button' }, { waitFor: 'place.plexHeld' }],
  },
  {
    name: 'home/place-by-title-plex-unknown',
    description: 'The sheet when Plex could not be asked: a quiet line says so, and the plan is as before',
    route: '/',
    overrides: {
      '/api/activity': blockedPackQueue({ need: 'packNumbering', episodes: [{ season: 2, number: 11, title: 'Part 11' }] }),
      '/api/import/place': placeProposalFixture({ plexUnknown: true }),
    },
    steps: [{ click: 'place.button' }, { waitFor: 'place.plexUnknown' }],
  },
  {
    name: 'home/add-to-library-in-library',
    description: 'The sheet when the library already has every episode: each file shown with the engine\'s refusal, and the amber sentence that there is nothing to add and that "Cancel download" clears it (the library\'s episodes stay)',
    route: '/',
    overrides: {
      '/api/activity': unclearPackQueue({ notAdded: true }),
      '/api/import/proposal': (() => {
        const a = unclearPackProposal();
        const files = a.proposal.files.slice(0, 7).map((f) => ({ ...f, refused: 'Not an upgrade for existing episode file(s). Existing quality: WEBDL-2160p. New Quality WEBDL-2160p.' }));
        return { ...a, proposal: { ...a.proposal, files, inLibrary: true } };
      })(),
    },
    steps: [{ click: 'manualImport.button' }, { waitFor: 'manualImport.inLibrary' }],
  },
  // --- What Core says per download (its verdict), and who answered (GET /api/activity `sources`, `engines`).
  {
    name: 'home/verdicts',
    description: 'A card for every need (amber sentence, "Needs your decision") and every note (one calm line, "Waiting" on an import); the health row says only some are replaced',
    route: '/',
    overrides: { '/api/activity': verdictQueue(), '/api/health/summary': [...healthCalm(), { id: 'stuck', level: 'info', params: { n: 6 } }] },
  },
  {
    name: 'home/verdicts-paused',
    description: 'Downloads paused: the notes that wait for the cleaner end "once downloads resume"',
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = verdictQueue({ waits: 'resume' });
        return { ...q, downloadSpeed: 0, items: q.items.filter((i) => i.verdict?.waits) };
      })(),
      '/api/downloads/paused': { paused: true },
      '/api/health/summary': pausedHealth(),
    },
  },
  {
    name: 'home/verdicts-disk-away',
    description: 'Downloads run but the library disk is not connected: the same notes end "once the library disk is connected again"',
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = verdictQueue({ waits: 'disk' });
        return { ...q, items: q.items.filter((i) => i.verdict?.waits) };
      })(),
    },
  },
  {
    name: 'home/verdicts-disk-away-fresh',
    description: 'The library disk is away and the page has just opened (its pause poll not answered yet): the notes already end "once the library disk is connected again", as Core says',
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = verdictQueue({ waits: 'disk' });
        return { ...q, items: q.items.filter((i) => i.verdict?.waits) };
      })(),
      // The pause poll never answers here: the line must not wait for it.
      '/api/downloads/paused': drop(),
    },
  },
  {
    name: 'home/group-torrents-unknown',
    description: "Five downloads of one show while qBittorrent's list was not read: the group says how many, not how many are downloading now",
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        const ep = q.items.find((i) => i.id === 'tv-11');
        const items = [4, 5, 6, 7, 8].map((n) => ({ ...ep, id: `tv-1${n}`, queueId: 10 + n, episodeId: 3000 + n, hash: `${n}${n}c0ffee12`.repeat(5), subtitle: `S03E0${n}`, release: `The.Lighthouse.Keepers.S03E0${n}.1080p.WEB-DL.DDP5.1.H.264-GRP`, speed: 0, seeds: null, position: null, timeleft: null, verdict: null }));
        return { ...q, downloadSpeed: null, uploadSpeed: null, items, sources: { movies: true, tv: true, torrents: false } };
      })(),
    },
  },
  {
    name: 'home/movie-import',
    description: 'Three movies the engine cannot place: one the cleaner never tries (needs your decision, with "Look for another version"), one it will import by itself ("Waiting"), one whose import it sent a moment ago ("Waiting", it asked the engine)',
    route: '/',
    overrides: { '/api/activity': (() => { const q = verdictQueue(); return { ...q, items: q.items.filter((i) => ['movie-93', 'movie-94', 'movie-96'].includes(i.id)) }; })() },
  },
  {
    name: 'home/movie-import-paused',
    description: 'Downloads paused: the movie the cleaner will import says it happens once downloads resume; the one whose import it already sent has no ending',
    route: '/',
    overrides: {
      '/api/activity': (() => { const q = verdictQueue({ waits: 'resume' }); return { ...q, downloadSpeed: 0, items: q.items.filter((i) => ['movie-93', 'movie-94', 'movie-96'].includes(i.id)) }; })(),
      '/api/downloads/paused': { paused: true },
      '/api/health/summary': pausedHealth(),
    },
  },
  {
    name: 'home/engine-pending',
    description: 'An episode the engine still tries to import (its title is not known yet): a calm line, "Waiting", the engine\'s words under "Details"',
    route: '/',
    overrides: { '/api/activity': (() => { const q = verdictQueue(); return { ...q, items: q.items.filter((i) => i.id === 'tv-95') }; })() },
  },
  {
    name: 'home/queue-silent',
    description: "The movies' queue did not answer: one line in its place, the shows' downloads and the pack as usual",
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.filter((i) => i.kind !== 'movie'), sources: { movies: false, tv: true, torrents: true } };
      })(),
    },
  },
  {
    name: 'home/torrents-unknown',
    description: "qBittorrent's list was not read: no speed line, no moves, the queue's downloads \"not known right now\", the packs from their jobs (no percent)",
    route: '/',
    overrides: {
      // As Core answers then (routes/library.ts): no row, so speed 0, no sources, no place; a downloading one is
      // null (verdict.ts: the list is needed); an import with no message says nothing; packs one per stored job.
      '/api/activity': (() => {
        const q = busyQueue();
        const items = q.items
          .filter((i) => i.queueId >= 0)
          .map((i) => ({ ...i, speed: 0, seeds: null, position: null, status: i.status === 'queued' ? 'downloading' : i.status, verdict: i.status === 'importPending' ? undefined : null }));
        const job = (o) => ({ queueId: -1, kind: 'tv', source: 'pack', episodeId: null, subtitle: null, quality: null, status: 'downloading', error: null, searchable: false, grabbed: false, progress: null, size: null, timeleft: null, speed: null, seeds: null, position: null, ...o });
        const pack = q.items.find((i) => i.queueId === -1);
        const packs = [
          job({ id: pack.id, libraryId: pack.libraryId, hash: pack.hash, title: pack.title, seriesPack: 'missing', release: pack.release, poster: pack.poster, privateSite: true, phase: 'downloading', verdict: null }),
          // A public pack the import kept (so it has its torrent): its need is known from the job alone.
          job({ id: 'pack-4b1d5eed4b1d5eed4b1d5eed4b1d5eed4b1d5eed', libraryId: 43, hash: '4b1d5eed4b1d5eed4b1d5eed4b1d5eed4b1d5eed', title: 'Kibbutz Summer', seriesPack: 'season:1', release: 'Kibbutz.Summer.S01.HEBREW.1080p.WEB-DL.AAC2.0.H.264-GRP', poster: q.items.find((i) => i.libraryId === 43)?.poster ?? null, privateSite: false, phase: 'kept', verdict: { need: 'packKept' } }),
        ];
        return { ...q, downloadSpeed: null, uploadSpeed: null, items: [...items, ...packs], sources: { movies: true, tv: true, torrents: false } };
      })(),
    },
  },
  {
    name: 'home/engines-silent',
    description: 'The engines run but neither queue answered (slow): both lines, the whole-show pack, never "the engines are down"',
    route: '/',
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.filter((i) => i.queueId === -1), engines: 'silent', sources: { movies: false, tv: false, torrents: true } };
      })(),
    },
  },
  {
    name: 'home/engines-made-again',
    description: 'Right after an update, while docker makes the engines again (Nov 16): the health card says in grey "The download engines are starting…", never in red "not running — try Restart", with the quiet note that a part got no answer; the list says the engines are starting',
    route: '/',
    // As Core answers then: the manager's phase is "ready" or on its way and its own "up" is minutes old (enginesItem
    // in system/health.ts: info, phase "starting"); the download program gave no list (the header); both queues silent.
    overrides: {
      '/api/activity': noQueue('starting'),
      '/api/health/summary': reply(200, engines('info', { phase: 'starting' }), { 'x-cineharbor-not-known': 'health' }),
    },
  },
  {
    name: 'home/engines-trying-again',
    description: 'A start of the engines failed for a passing reason and is tried again by itself within two minutes: the same grey line, and, with Details open, the line "…: the last try did not work, trying again by itself — a few minutes"; no red, no Fix link on it',
    route: '/',
    overrides: { '/api/activity': noQueue('starting'), '/api/health/summary': engines('info', { phase: 'retrying' }) },
    steps: [{ click: 'health.details' }, { wait: 200 }],
  },
  {
    name: 'home/confirm-replace',
    description: '"Look for another version" on a download the engine grabbed: the question says this version is not picked again, on "Look for another version" / "Keep"',
    route: '/',
    fullPage: false,
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.filter((i) => i.id === 'movie-1') };
      })(),
    },
    steps: [{ click: 'queue.replace' }, { wait: 300 }],
  },
  {
    name: 'home/cancel-gone',
    description: 'Cancel on a download already gone (a second tap, the other device): Core answers "gone" and the toast says nothing was changed, not "couldn\'t cancel"',
    route: '/',
    fullPage: false,
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.filter((i) => i.id === 'movie-1') };
      })(),
      'POST /api/queue/remove': reply(200, { ok: true, gone: true }),
    },
    steps: [{ click: 'queue.cancel' }, { click: 'queue.cancel', in: '[role="alertdialog"]' }, { waitFor: 'queue.gone' }],
  },
  {
    name: 'home/replace-not-searching',
    description: '"Look for another version" deleted the download but no search could be started: the toast says so and where to search',
    route: '/',
    fullPage: false,
    overrides: {
      '/api/activity': (() => {
        const q = busyQueue();
        return { ...q, items: q.items.filter((i) => i.id === 'movie-1') };
      })(),
      'POST /api/queue/remove': reply(200, { ok: true, searching: false }),
    },
    steps: [{ click: 'queue.replace' }, { click: 'queue.replace', in: '[role="alertdialog"]' }, { waitFor: 'queue.notSearching' }],
  },
  {
    name: 'home/paused-during-switch',
    description: 'The owner had paused the downloads before "Switch now": the switch holds the pause while it runs, and will not end it',
    route: '/',
    overrides: {
      '/api/activity': stillQueue(),
      '/api/downloads/paused': { paused: true, owner: 'switch', endsItself: false },
      '/api/health/summary': pausedHealth(),
    },
  },
  {
    name: 'home/engines-held',
    description: 'Everything stopped by "Stop everything": the green card says the disks may be unplugged, with "Start everything again"',
    route: '/',
    overrides: {
      '/api/activity': noQueue('held'),
      '/api/health/summary': [...engines('info', { phase: 'idle', held: 'stop_everything' }), { id: 'paused', level: 'info' }],
      '/api/vpn/status': { enabled: true, connected: false },
      // As Core answers it in this stage: Stop everything holds the pause and has stopped everything, so Home
      // offers no Resume and does not say that seeding continues.
      '/api/downloads/paused': { paused: true, owner: 'stop_everything', endsItself: true, allStopped: true },
      '/api/quiet-all': { phase: 'stopped', owing: [], working: false, ejected: ['/Volumes/Library Disk'], notEjected: [], connected: [] },
    },
  },
  {
    name: 'home/engines-down',
    description: 'The engines do not answer: the queue is unknown (engines "down"), not empty',
    route: '/',
    overrides: {
      // As Core answers when both engines are silent and nothing holds them (routes/library.ts, `engines`).
      '/api/activity': noQueue('down'),
      '/api/health/summary': engines('error', { phase: 'error' }),
      '/api/vpn/status': { enabled: true, connected: false },
    },
  },
  {
    name: 'home/engines-other-disk',
    description: "Another disk is at the library disk's place: Home's health line points to the Download engines card, not to a restart",
    route: '/',
    overrides: {
      '/api/activity': noQueue('down'),
      // system/health.ts enginesItem: the start waits for a library disk, its case in `disk`.
      '/api/health/summary': engines('error', { phase: 'error', disk: 'library_disk_changed' }),
      '/api/vpn/status': { enabled: true, connected: false },
    },
  },
  {
    name: 'home/engines-library-disk-unknown',
    description: 'The disk at the library\'s place cannot be told right now: Home says downloads are stopped and CineHarbor checks every minute (no name)',
    route: '/',
    overrides: {
      '/api/activity': noQueue('down'),
      '/api/health/summary': engines('error', { phase: 'error', disk: 'library_disk_unknown' }),
      '/api/vpn/status': { enabled: true, connected: false },
    },
  },
  {
    name: 'home/engines-disk-unnoted',
    description: 'No id on file for the library disk and a copy mounted too: Home says CineHarbor waits for the owner to say which disk is the library disk, and where',
    route: '/',
    overrides: {
      '/api/activity': noQueue('down'),
      // system/health.ts enginesItem: library_disk_unknown with the status' diskUnnoted.
      '/api/health/summary': engines('error', { phase: 'error', disk: 'library_disk_unnoted' }),
      '/api/vpn/status': { enabled: true, connected: false },
    },
  },
  {
    name: 'home/engines-library-disk-away',
    description: 'The library disk is not connected (the owner pulled it, Nov 26): Home names it, says downloads are stopped until it is back and nothing was deleted',
    route: '/',
    overrides: {
      '/api/activity': noQueue('down'),
      // system/health.ts enginesItem: library_disk_missing with the disk's name, as the start's error says it.
      '/api/health/summary': engines('error', { phase: 'error', disk: 'library_disk_missing', name: 'Alder Media' }),
      '/api/vpn/status': { enabled: true, connected: false },
    },
  },
  {
    name: 'home/network-wifi-used',
    description: "The Mac is plugged in by cable and uses its Wi-Fi: Home's health card counts one thing that needs attention and says what to do on the Mac",
    route: '/',
    // system/macnetwork.ts networkItem: the line goes by its `state`.
    overrides: { '/api/health/summary': [...healthCalm(), { id: 'network', level: 'warn', params: { state: 'wifiUsed' } }] },
  },
  {
    name: 'home/network-slow-cable',
    description: "The Mac's network cable works at 100 Mbps: Home's health card says a 4K film needs more and what to check",
    route: '/',
    overrides: { '/api/health/summary': [...healthCalm(), { id: 'network', level: 'warn', params: { state: 'slowCable', speed: 100 } }] },
  },
  {
    name: 'home/copy-running',
    description: 'The library is being copied to a new disk (one line on Home)',
    route: '/',
    overrides: ({ now }) => ({ '/api/library-move': copy(now) }),
  },
  {
    name: 'home/copy-finished',
    description: 'The library copy is done and waits for "Switch now"',
    route: '/',
    overrides: ({ now }) => ({ '/api/library-move': copy(now, { phase: 'copied', copiedBytes: 9.1e12, rateBps: 0 }) }),
  },
  {
    name: 'home/unreachable',
    description: 'Home cannot be reached: every load of /api/settings is cut ("cannot reach CineHarbor")',
    route: '/',
    // Every load of the settings is cut, not only the first: Chromium silently sends a GET again when a
    // kept-alive connection is cut before any answer, and that second try would get through.
    overrides: { '/api/settings': drop() },
  },
  // --- Viewing mode (GET /api/viewing): somebody watches through Plex, so downloads are slowed and heavy jobs wait.
  {
    name: 'home/viewing',
    description: 'Someone is watching: downloads slowed; a download with sources reads "slow until the viewing ends", not "no sources"',
    route: '/',
    overrides: ({ now }) => ({ '/api/activity': slowedQueue(), '/api/viewing': watching(now) }),
  },
  // An update while somebody watches (GET /api/update/status `waitingFor`, core/src/updater/updater.ts): the banner.
  {
    name: 'home/update-waits-viewing',
    description: 'Someone is watching: the new version is offered as usual, and the banner says it installs by itself after the viewing',
    route: '/',
    overrides: ({ now }) => ({ '/api/viewing': watching(now), '/api/update/status': updateStatus(now, { latest: '0.9.231', available: true, waitingFor: 'viewing' }) }),
  },
  {
    name: 'home/update-restart-waits-viewing',
    description: 'The new version is in place, and its restart waits for the viewing: the banner says so, with "Restart now"',
    route: '/',
    overrides: ({ now }) => ({ '/api/viewing': watching(now), '/api/update/status': updateStatus(now, { latest: '0.9.231', available: true, state: 'restarting', waitingFor: 'viewing' }) }),
  },
  {
    name: 'home/viewing-paused-downloads',
    description: 'Someone is watching while the owner has paused the downloads: only seeding is slowed',
    route: '/',
    overrides: ({ now }) => ({ '/api/activity': { ...stillQueue(), uploadSpeed: 498e3 }, '/api/downloads/paused': { paused: true }, '/api/health/summary': pausedHealth(), '/api/viewing': watching(now) }),
  },
  {
    name: 'home/viewing-waiting-two',
    description: 'Someone is watching; Organize and a move wait for the end of the viewing',
    route: '/',
    overrides: ({ now }) => ({ '/api/activity': slowedQueue(), '/api/viewing': watching(now, { waiting: twoWaiting(now) }) }),
  },
  {
    name: 'home/viewing-waiting-after',
    description: 'The viewing ended; two jobs still wait their turn (nothing in the way): Home does not say someone watches',
    route: '/',
    overrides: ({ now }) => ({ '/api/viewing': viewing({ seenAt: new Date(now - 4 * 60e3).toISOString(), waitingFor: null, waiting: twoWaiting(now) }) }),
  },
  {
    name: 'home/viewing-cleanup-left',
    description: 'A move to the Trash that waited left some titles in place: Home says so in amber',
    route: '/',
    overrides: ({ now }) => ({
      '/api/viewing': viewing({
        seenAt: new Date(now - 50 * 60e3).toISOString(),
        done: [{ id: '1731265400000', job: 'cleanup', at: new Date(now - 45 * 60e3).toISOString(), outcome: 'started', summary: { ok: 1, failed: 2 }, errors: ['disk_not_connected'] }],
      }),
    }),
  },
  {
    name: 'home/viewing-still-slow',
    description: 'The viewing ended 25 minutes ago but the slow speeds could not be put back yet (amber)',
    route: '/',
    overrides: ({ now }) => ({
      '/api/viewing': viewing({ state: 'restoring', restoring: true, seenAt: new Date(now - 25 * 60e3).toISOString(), upInForce: 512000, downInForce: 2097152 }),
    }),
  },
  {
    name: 'home/viewing-off-still-slow',
    description: 'Viewing mode switched off 25 minutes ago, the speeds not put back yet: amber, without "the viewing has ended"',
    route: '/',
    overrides: ({ now }) => ({
      '/api/viewing': viewing({ enabled: false, state: 'off', restoring: true, seenAt: new Date(now - 25 * 60e3).toISOString(), upInForce: 512000, downInForce: 2097152 }),
    }),
  },
  {
    name: 'home/viewing-after-failed',
    description: 'Nobody watches; a move that waited for the viewing did not start (not enough space): amber, details in Settings',
    route: '/',
    overrides: ({ now }) => ({
      '/api/viewing': viewing({ seenAt: new Date(now - 3 * 3600e3).toISOString(), done: [{ id: '1731265331000', job: 'move', at: new Date(now - 2 * 3600e3).toISOString(), outcome: 'failed', error: 'not_enough_space' }] }),
    }),
  },
  {
    name: 'home/recently-watched',
    description: 'The "Recently watched" page (the calm install\'s list), with its note on how often Plex is looked at',
    route: '/watched',
  },
  {
    name: 'home/place-by-count',
    description: 'The sheet of "Put each file in its own episode" on that pack: its opening says the files go by the download\'s own count; the first file (both parts) and the last are already in place, each other file goes one number up and says what it replaces (the next episode); "Put 13 files in place"',
    route: '/',
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', counted: true, owes: true }), '/api/import/place': placeCountFixture() },
    steps: [{ click: 'place.button' }, { waitFor: 'place.introCount' }],
  },
  {
    name: 'home/place-by-count-unsure',
    description: 'The same sheet for a pack whose count is not certain: every file says its name has no title and the count does not tell which episode it is; nothing to send',
    route: '/',
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', episodes: [{ season: 2, number: 11, title: 'Part 11' }] }), '/api/import/place': placeCountFixture({ unsure: true }) },
    steps: [{ click: 'place.button' }, { waitFor: 'place.nothing' }],
  },
  {
    name: 'home/remove-from-list-done',
    description: 'After a tap on "Remove from the list" on the pack that only shares on: the toast says it was taken off the list, goes on sharing, and is deleted by itself once that is done',
    route: '/',
    fullPage: false,
    // Good news stays four seconds (it is no longer drawn as a failure, which stays eight): the picture is taken at once.
    soon: true,
    overrides: { '/api/activity': blockedPackQueue({ note: 'cleanerReleases', joined: 2, seed: { left: 149 * 60 } }), 'POST /api/queue/remove': { ok: true, listOnly: true } },
    steps: [{ click: 'queue.listOnly', soon: true }, { waitFor: 'queue.listOnlyDone' }],
  },
  {
    name: 'home/place-done-still-sharing',
    description: 'Right after "Put each file in its own episode" came in whole, while its "being added" record is still young (`adding`): the card does NOT say "Being added… it leaves this list once the engine is done"; it says each file is in its own episode, nothing is missing, and that it stays to finish its sharing, beside "Remove from the list"; the corner says "Still sharing"',
    route: '/',
    overrides: { '/api/activity': (() => { const a = blockedPackQueue({ note: 'cleanerReleases', placed: 13, seed: { left: 149 * 60 } }); for (const i of a.items) i.adding = true; return a; })() },
  },
  {
    name: 'home/place-partly',
    description: 'A placement that ended short: "12 of 13 files are in their own episodes. Not added (1):", the file\'s name in a box (left to right, broken inside the card), then how to try again; the button "Put each file in its own episode" is there, and no Cancel while it owes its sharing',
    route: '/',
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', tried: true, episodes: [{ season: 1, number: 12, title: 'Cold Harbor' }], placed: 12, of: 13, names: ['Harbor.Lights.S01E11.iNTERNAL.MULTi.480p.WEB.x264-GRP.mkv'], owes: true }) },
  },
  {
    name: 'home/place-sent',
    description: 'The OK of "Put each file in its own episode" was taken: the toast "Sent. The episodes are put in place within a few minutes…" in the calm style of good news (the accent ground, black words), not the red border of a failure',
    route: '/',
    fullPage: false,
    soon: true,
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', counted: true, owes: true }), '/api/import/place': placeCountFixture(), 'POST /api/import/place': { ok: true, files: 13 } },
    steps: [{ click: 'place.button' }, { waitFor: 'place.introCount' }, { click: 'place.confirm', soon: true }, { waitFor: 'place.sent' }],
  },
  {
    name: 'home/place-core-failed',
    description: 'The OK of "Put each file in its own episode" failed inside CineHarbor itself (it answered 500): the sheet stays open and says "Something went wrong inside CineHarbor, not in the engine, so nothing was added. Send a report from Settings." - not "The engine refused the import"',
    route: '/',
    fullPage: false,
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', counted: true, owes: true }), '/api/import/place': placeCountFixture(), 'POST /api/import/place': reply(500, { error: "Cannot read properties of undefined (reading 'db')" }) },
    steps: [{ click: 'place.button' }, { waitFor: 'place.introCount' }, { click: 'place.confirm' }, { waitFor: 'manualImport.coreFailed' }],
  },
  {
    name: 'home/place-engine-refused',
    description: 'The same OK refused by the engine (503 `refused`): the sheet keeps the engine\'s words, "The engine refused the import, so nothing was added. Try again in a minute."',
    route: '/',
    fullPage: false,
    overrides: { '/api/activity': blockedPackQueue({ need: 'packNumbering', counted: true, owes: true }), '/api/import/place': placeCountFixture(), 'POST /api/import/place': reply(503, { error: 'refused' }) },
    steps: [{ click: 'place.button' }, { waitFor: 'place.introCount' }, { click: 'place.confirm' }, { waitFor: 'manualImport.refusedAll' }],
  },
];
