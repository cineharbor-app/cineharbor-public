// Settings in its states. The page is long: `focus` names the heading of the card the state is about,
// and that card is also saved on its own (<file>.focus.png) to look at it closely.
import { copy, halfHour, twoWaiting } from './home.mjs';
import { engineHost, engineHostLeaving, disks, mainDisk, updateStatus, viewing, watching, TVS_AV1, APPLE_TV, APPLE_TV_2, airView, appleTvs, screen, SWITCHER, selfTestView } from '../fixtures/base.mjs';
import { drop, reply } from '../mocks.mjs';
import { TVS } from '../fixtures/base.mjs';

/** A made-up Google TV Streamer in Devices at home (tv/devices.ts `DeviceView`), and its mark. */
const GTV_KEY = 'c0ffee012345';
const GTV_DEVICES = (now) => ({
  devices: [
    { key: GTV_KEY, kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Google TV Streamer', name: 'Den Streamer', model: 'Google TV Streamer', today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 },
    { key: 'b0ffee012345', kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Chromecast', name: 'Kitchen Chromecast', model: 'Chromecast', today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 },
  ],
  searching: false,
  searchedAt: now - 20_000,
  failed: false,
  now,
});
import { MOVIES, SHOWS, GB } from '../fixtures/library.mjs';
import { poster } from '../fixtures/art.mjs';

const second = (o = {}) =>
  mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, fsType: 'exfat', sizeBytes: 4e12, freeBytes: 2.86e12, hardlinks: false, movies: 38, shows: 4, itemsBytes: 1.1e12, ...o });
const twoDisks = (o = {}) => disks({ disks: [mainDisk(), second()], newItemsDisk: 'fast-ssd', ...o });
// Held engines: Core's hold() stops them and sets phase 'idle' (stack/manager.ts); only while the stop
// is still running (a disk being disconnected, stage 'stopping') is the phase still 'ready'.
const held = (hold, phase = 'idle') => ({ phase, message: '', error: null, log: [], dockerInstalled: true, dockerRunning: true, holds: [hold], containers: [] });

// The engines' start refuses another disk at the library's place (core/src/stack/manager.ts doApply/status): it
// stopped the engines (their containers are there, stopped), and `diskChanged` says what is on that disk.
const otherDisk = (o = {}) => ({
  phase: 'error', message: '', error: 'library_disk_changed: Library Disk', dockerInstalled: true, dockerRunning: true, holds: [], enginesUp: false, applying: false,
  log: ['"Library Disk" at the library\'s path is not the library disk that was there (another volume id) — nothing is made on it and the engines stay stopped', 'Waiting for the library disk itself to be at its place — checking again every minute…'],
  containers: ['gluetun', 'qbittorrent', 'sonarr', 'radarr', 'prowlarr', 'bazarr'].map((service) => ({ service, state: 'exited', health: '' })),
  diskChanged: { root: '/Volumes/Library Disk/CineHarbor', name: 'Library Disk', uuid: '0A1B2C3D-0000-4000-8000-00000000000A', sizeBytes: 24e12, usedBytes: 0.31e9, holdsLibrary: false, ...o },
});

const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);

// A move between disks that has been running for an hour (GET /api/library-disks `moves`, MoveJob in
// core/src/system/librarydisks.ts): while it runs, a cleanup cannot start (LibraryDisks.movesRunning).
const movingNow = (now) => ({
  id: String(now - 3600e3), kind: 'movie', ids: range(2001, 12), titles: MOVIES.slice(0, 12).map((m) => m.title), to: 'fast-ssd',
  fromFolders: ['/movies'], toFolder: '/fast-ssd/movies', bytes: 410 * GB, startedAt: now - 3600e3, seen: true,
});

// Cleanup suggestions (GET /api/cleanup/suggestions, core/src/routes/organize.ts).
const suggestions = (now) => [
  { kind: 'movie', id: MOVIES[1].id, title: MOVIES[1].title, year: MOVIES[1].year, poster: poster(MOVIES[1].title), size: 9.1 * GB, reason: 'watched_long_ago', lastViewed: new Date(now - 200 * 86400e3).toISOString(), added: null },
  { kind: 'movie', id: MOVIES[3].id, title: MOVIES[3].titleHe, year: MOVIES[3].year, poster: poster(MOVIES[3].title), size: 7.4 * GB, reason: 'never_watched', lastViewed: null, added: new Date(now - 420 * 86400e3).toISOString() },
  { kind: 'tv', id: SHOWS[2].id, title: SHOWS[2].title, year: SHOWS[2].year, poster: poster(SHOWS[2].title), size: 31 * GB, reason: 'watched_long_ago', lastViewed: new Date(now - 150 * 86400e3).toISOString(), added: null },
];

// The three suggested titles, tapped "move to the Trash" while somebody watches: Core's waiting line names them.
const cleanupWaiting = (now, at = now) => ({
  id: '1731265400000', job: 'cleanup', at: new Date(at).toISOString(), n: 3,
  items: suggestions(now).map((s) => ({ kind: s.kind, id: s.id })),
});

export default [

  // The engines' host (core/src/stack/hostswitch.ts, Settings → "The engines' host"): GET /api/stack/host.
  {
    name: 'settings/host',
    description: "The engines' host card on a calm install: Docker Desktop runs the engines, open; no button, no other program named",
    route: '/settings',
    focus: 'engineHost.title',
    overrides: {},
  },
  {
    name: 'settings/host-move-install',
    description: "A Mac still on OrbStack with no Docker Desktop: the engines keep running there; the card says CineHarbor no longer supports it, to install Docker Desktop, with its Install button",
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({ '/api/stack/host': engineHostLeaving(now, { state: 'install' }) }),
  },
  {
    name: 'settings/host-move-open',
    description: 'A Mac still on OrbStack with Docker Desktop installed and never opened: the card asks to open it once and accept its terms; the move begins after that',
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({ '/api/stack/host': engineHostLeaving(now, { state: 'waiting', why: 'not_open' }) }),
  },
  {
    name: 'settings/host-move-waiting',
    description: 'A Mac still on OrbStack, Docker Desktop ready: the move waits until nobody has watched anything for half an hour',
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({ '/api/stack/host': engineHostLeaving(now, { state: 'waiting', why: 'viewing' }) }),
  },
  {
    name: 'settings/host-moving',
    description: "The move to Docker Desktop in its middle: OrbStack stopped and closed, Docker Desktop opening; the steps, and that downloads and access from outside stop for about 15 minutes",
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({
      '/api/stack/host': engineHost(now, {
        chosen: 'docker-desktop',
        hosts: [{ id: 'docker-desktop', name: 'Docker Desktop', installed: true, running: true }],
        working: true,
        leaving: { state: 'moving' },
        switch: {
          from: 'orbstack', to: 'docker-desktop', phase: 'starting', auto: true, at: now - 3 * 60e3, phaseAt: now - 70e3,
          steps: ['+0 s the engines are stopped (held for the switch)', '+41 s compose down on OrbStack: ended well', '+44 s no container of CineHarbor\'s is left on OrbStack', '+51 s OrbStack quit in 6 s', '+52 s the chosen host is now Docker Desktop', '+53 s Docker Desktop asked to open: ended in 1 s'],
        },
      }),
    }),
  },
  {
    name: 'settings/host-moved',
    description: 'Five hours after the move worked: "The download engines moved to Docker Desktop at …", and no other program named anywhere on the card',
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({
      '/api/stack/host': engineHost(now, {
        switch: { from: 'orbstack', to: 'docker-desktop', phase: 'done', outcome: 'switched', auto: true, at: now - 5 * 3600e3, phaseAt: now - 5 * 3600e3 + 400e3, endedAt: now - 5 * 3600e3 + 400e3, steps: ['+398 s the engines are up after 141 s', '+400 s done: the engines run on Docker Desktop'] },
        other: { at: now - 60e3, host: 'orbstack', installed: true, running: false },
      }),
    }),
  },
  {
    name: 'settings/host-move-back',
    description: 'A move that went back to OrbStack: the outcome with Core\'s words, and that the next try comes once Docker Desktop is open on the Mac, from a given time on',
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({
      '/api/stack/host': engineHostLeaving(
        now,
        { state: 'waiting', why: 'later', nextAt: now - 3600e3 + 900e3, last: { at: now - 2 * 3600e3, outcome: 'rolled_back' } },
        {
          switch: {
            from: 'orbstack', to: 'docker-desktop', phase: 'done', outcome: 'rolled_back', failedAt: 'up', auto: true, at: now - 2 * 3600e3, phaseAt: now - 2 * 3600e3 + 900e3, endedAt: now - 2 * 3600e3 + 900e3,
            why: 'the engines did not start on Docker Desktop (docker_start_timeout)',
            steps: ['+660 s going back to OrbStack: the engines did not start on Docker Desktop', '+700 s back on OrbStack: the engines\' start asked'],
          },
        },
      ),
    }),
  },
  {
    name: 'settings/host-move-stopped',
    description: 'Two tries of the move went back: CineHarbor stopped trying by itself; what to do on the Mac, and the "Try again" button',
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({
      '/api/stack/host': engineHostLeaving(
        now,
        { state: 'stopped', last: { at: now - 5 * 3600e3, outcome: 'rolled_back' } },
        {
          switch: {
            from: 'orbstack', to: 'docker-desktop', phase: 'done', outcome: 'rolled_back', failedAt: 'up', auto: true, at: now - 5 * 3600e3, phaseAt: now - 5 * 3600e3 + 900e3, endedAt: now - 5 * 3600e3 + 900e3,
            why: 'the engines did not start on Docker Desktop (docker_start_timeout)',
            steps: ['+660 s going back to OrbStack: the engines did not start on Docker Desktop', '+700 s back on OrbStack: the engines\' start asked'],
          },
        },
      ),
    }),
  },
  {
    name: 'settings/host-held',
    description: "A move that could not go back (Docker Desktop could not be quit): the engines held, CineHarbor trying again by itself",
    route: '/settings',
    focus: 'engineHost.title',
    overrides: ({ now }) => ({
      '/api/stack/host': engineHost(now, {
        leaving: { state: 'held', nextAt: now + 7 * 60e3 },
        switch: {
          from: 'orbstack', to: 'docker-desktop', phase: 'done', outcome: 'failed', failedAt: 'up', auto: true, at: now - 3600e3, phaseAt: now - 1800e3, endedAt: now - 1800e3,
          why: "the engines did not start on Docker Desktop (docker_start_timeout); then 2 process(es) of Docker Desktop outlived KILL: left held",
          steps: ['+1790 s 2 process(es) of Docker Desktop outlived KILL', '+1800 s the engines are left stopped (held for the switch)'],
          retry: { tries: 2, nextAt: now + 7 * 60e3, lastAt: now - 3 * 60e3 },
        },
      }),
    }),
  },
  { name: 'settings/overview', description: 'The whole Settings page of a calm install', route: '/settings', overrides: {} },
  ...[
    ['plex-sound', 'on, as by default, nothing set to English yet: no count line', { enabled: true, chosen: 0 }],
    ['plex-sound-count', 'on, with the count line (37 files)', { enabled: true, chosen: 37 }],
    ['plex-sound-count-one', 'on, with the count line for one file', { enabled: true, chosen: 1 }],
    ['plex-sound-off', 'off, nothing set to English yet', { enabled: false, chosen: 0 }],
    ['plex-sound-off-count', 'off after files were set to English: the count stays', { enabled: false, chosen: 37 }],
  ].map(([name, what, answer]) => ({
    name: `settings/${name}`,
    description: `The switch "When a file has several sound tracks, choose English", under Plex: ${what}`,
    route: '/settings',
    overrides: { '/api/plex/sound': answer },
    steps: [{ scrollTo: 'plexSound.enabled' }],
    fullPage: false,
  })),
  // A save that failed: home refused it (Core's own answer when its store cannot save the switch: 500 with SQLite's
  // message), or its answer was lost; the box shows what home last said (off), one line says which.
  ...[
    ['plex-sound-refused', 'turning it on was refused by home', reply(500, { error: 'database is locked' }), 'plexSound.saveRefused'],
    ['plex-sound-no-answer', 'turning it on got no answer from home', drop(), 'plexSound.saveNoAnswer'],
  ].map(([name, what, post, line]) => ({
    name: `settings/${name}`,
    description: `The switch "When a file has several sound tracks, choose English", under Plex: ${what}`,
    route: '/settings',
    overrides: { '/api/plex/sound': { enabled: false, chosen: 37 }, 'POST /api/plex/sound': post },
    steps: [{ scrollTo: 'plexSound.enabled' }, { click: 'plexSound.enabled', in: '#plex-sound' }, { waitFor: line }, { scrollTo: 'plexSound.enabled' }],
    fullPage: false,
  })),
  {
    name: 'settings/rules',
    description: 'The rules of what downloads automatically: per kind, the genres and then the original languages not downloaded automatically (Chinese on for films)',
    route: '/settings',
    focus: 'rules.title',
    overrides: {},
  },
  {
    name: 'settings/tvs-av1',
    description: 'The TVs card after Core learned what each TV plays: under one TV "does not play AV1 as it is", under the other "plays AV1 as it is", and one line under the list about the preference that follows',
    route: '/settings',
    focus: 'tvs.title',
    overrides: { '/api/tvs': TVS_AV1 },
  },
  // Apple TV (web/src/components/AppleTvPanel.tsx; GET /api/appletvs is `list` of core/src/tv/appletv/pairing.ts).
  {
    name: 'settings/appletv-offered',
    description: 'The Apple TV card under the TVs: two Apple TVs found on the network, neither paired, each with its generation and a Pair button',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({ '/api/appletvs': appleTvs(now, [APPLE_TV(), APPLE_TV_2()]) }),
  },
  {
    name: 'settings/appletv-off',
    description: 'The Apple TV card when the boxes say pairing is switched off: "cannot be paired now", no Pair button, and where on the Apple TV to change it',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({ '/api/appletvs': appleTvs(now, [APPLE_TV({ canPair: 'off' }), APPLE_TV_2({ canPair: 'off' })]) }),
  },
  {
    name: 'settings/appletv-paired',
    description: 'The Apple TV card with paired boxes: one paired, with the quiet action "Check the connection" and the sentence that the check may wake the box; one that the box no longer accepts (the red line only, no green "Paired"; pair again); one that does not answer now (asleep: no name); each with Forget',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [
        APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' } }),
        APPLE_TV_2({ paired: true, pairedAt: now - 9 * 86400e3, check: { at: now - 7200e3, result: 'refused' } }),
        APPLE_TV({ id: '51d0e3aa0b77', name: null, found: false, canPair: 'not_said', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'no_answer' } }),
      ]),
    }),
  },
  // Playing directly on an Apple TV (AirPlay; web/src/components/AirPlay.tsx, GET /api/airplay of core/src/routes/airplay.ts).
  {
    name: 'settings/airplay',
    description: 'The Apple TV card with "Play directly (AirPlay)" on each box: one ready (set up with a code), one being set up now with the code shown on its TV awaited here, and the sentence under the rows that says what playing directly is',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' } }), APPLE_TV_2()]),
      '/api/airplay': { boxes: { [APPLE_TV().id]: airView({ paired: 'pin' }), [APPLE_TV_2().id]: airView({ name: 'Study Apple TV', phase: 'pairing', since: now - 10e3, code: true, until: now + 110e3 }) } },
    }),
  },
  {
    name: 'settings/airplay-ends',
    description: 'How setting up ended, on each box: one that lets anyone at home play (no code was needed), one that said no (and where on the Apple TV to allow it)',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV(), APPLE_TV_2()]),
      '/api/airplay': { boxes: { [APPLE_TV().id]: airView({ paired: 'transient', lastPair: { at: now - 20e3, end: 'paired_open' } }), [APPLE_TV_2().id]: airView({ name: 'Study Apple TV', lastPair: { at: now - 60e3, end: 'refused' } }) } },
    }),
  },
  {
    name: 'settings/airplay-test',
    description: '"Test AirPlay" results on each box (manager.ts `probe`, view `probe`): on the first, a box whose way is known (the play queue), tested by that way only with Apple\'s sample, both played, with the link "Test every way again" (airplay-known); on the second, nothing played (send a report)',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3 }), APPLE_TV_2({ paired: true, pairedAt: now - 9 * 86400e3 })]),
      '/api/airplay': {
        boxes: {
          [APPLE_TV().id]: airView({ paired: 'pin', way: 'queue', probe: { at: now - 120e3, end: 'done', known: true, results: [
            { test: 'apple', outcome: 'played', play: 200, asked: 0 },
            { test: 'queue', outcome: 'played', play: 200, asked: 3, infoStatus: 403 },
          ] } }),
          [APPLE_TV_2().id]: airView({ name: 'Study Apple TV', paired: 'transient', probe: { at: now - 600e3, end: 'done', results: [
            { test: 'apple', outcome: 'not_played', play: 200, asked: 0 },
            { test: 'address', outcome: 'asked_nothing', play: 200, asked: 0 },
            { test: 'name', outcome: 'asked_nothing', play: 200, asked: 0 },
            { test: 'queue', outcome: 'asked_nothing', play: 200, asked: 0 },
          ] } }),
        },
      },
    }),
  },
  // The path to the screen (web/src/components/ScreenPath.tsx; GET /api/screen of core/src/routes/screenpath.ts).
  {
    name: 'settings/screen-path',
    description: 'The Apple TV card with "Connected to:" on each box: one through the living room TV\'s input and a switcher\'s port 3, one being set (the TV chosen, its inputs read with their own labels, a switcher and its port)',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' } }), APPLE_TV_2()]),
      '/api/screen': screen({ switchers: [SWITCHER], paths: { [`atv-${APPLE_TV().id}`]: { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'HDMI 4', switcher: { id: SWITCHER.id, port: 3 } } } }),
      '/api/screen/inputs/uuid%3Alg-living': { inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_2', label: 'Game console' }, { id: 'HDMI_4', label: 'HDMI 4' }] },
    }),
    steps: [{ click: 'screen.set', in: `[data-screen-path="atv-${APPLE_TV_2().id}"]` }, { wait: 300 }, { click: 'screen.readInputs' }, { wait: 500 }],
  },
  {
    name: 'settings/selftest',
    description: 'The card "Test every way to watch": the living room TV chosen, with Plex on it, Google Cast and AirPlay through its switcher, and Plex on the Apple TV; the last test of it (each way with Core\'s verdict, as the route sends it): Plex on the TV works, Google Cast works except the minute forward, AirPlay never started playing, Plex on the Apple TV not known (the box was not ready)',
    route: '/settings',
    focus: 'selftest.title',
    overrides: ({ now }) => {
      const ok = (step, why) => ({ step, verdict: 'ok', ...(why ? { why } : {}) });
      const all = ['plays', 'plex_sees', 'pause', 'resume', 'seek', 'stop', 'plex_kept', 'not_watched', 'restore'].map((s) => ok(s));
      const ways = [
        { device: 'lg-uuid:lg-living', kind: 'lg_tv', way: 'lg_plex', name: 'Living room TV' },
        { device: 'cast-c0ffee012345', kind: 'cast_tv', way: 'cast', name: 'Google TV Streamer' },
        { device: 'atv-0123456789ab', kind: 'apple_tv', way: 'airplay', name: 'Living room Apple TV' },
        { device: 'atv-0123456789ab', kind: 'apple_tv', way: 'atv_plex', name: 'Living room Apple TV' },
      ];
      return {
        '/api/selftest': selfTestView({
          screens: [{ id: 'lg-uuid:lg-living', kind: 'lg_tv', name: 'Living room TV', noPath: false, ways }],
          lasts: {
            'lg-uuid:lg-living': {
              at: now - 600e3,
              end: 'done',
              plexBack: 'put_back',
              results: [
                { device: ways[0].device, way: 'lg_plex', verdict: 'works', missing: [], unsure: [], steps: [ok('screen', 'woken'), ok('start'), ok('sound'), ...all] },
                { device: ways[1].device, way: 'cast', verdict: 'works', missing: ['seek'], unsure: [], steps: [ok('screen', 'was_on'), ok('start'), ok('sound'), ok('subtitles', 'track_on'), ...all.map((x) => (x.step === 'seek' ? { step: 'seek', verdict: 'failed', why: 'not_moved' } : x))] },
                { device: ways[2].device, way: 'airplay', verdict: 'does_not_work', missing: [], unsure: [], steps: [ok('screen', 'was_on'), { step: 'start', verdict: 'failed', why: 'never_played' }, ok('stop'), ok('restore')] },
                { device: ways[3].device, way: 'atv_plex', verdict: 'not_known', missing: [], unsure: [], steps: [ok('screen', 'was_on'), { step: 'start', verdict: 'not_known', why: 'box_not_ready' }, ok('stop'), ok('restore')] },
              ],
              changedAfter: ['sound'],
              leftOver: [{ item: 'plex', atSec: 2460 }, { item: 'sound', device: 'atv-0123456789ab', way: 'airplay' }, { item: 'plays', device: 'atv-0123456789ab', way: 'atv_plex' }],
              ratingKey: '27001',
              woke: [{ tv: 'uuid:lg-living', device: 'lg-uuid:lg-living', apps: ['cdp-30', 'com.webos.app.hdmi4'] }],
            },
          },
        }),
      };
    },
  },
  {
    name: 'settings/selftest-old',
    description: 'The card "Test every way to watch" days after the tests (Nov 26: week-old results and "Turn it off" stood on the card): the den TV\'s test of 3 days ago is gone by its age, the bedroom TV\'s was hidden with its "×" (Core keeps it), the living room TV\'s of 20 hours ago is shown with its "×" and no longer offers to turn the TV off; the hall TV\'s of 4 days ago still says only that its sound may have been left off, with "I checked it" (a new test of it waits for that)',
    route: '/settings',
    focus: 'selftest.title',
    overrides: ({ now }) => {
      const ok = (step) => ({ step, verdict: 'ok' });
      const all = ['start', 'plays', 'plex_sees', 'pause', 'resume', 'seek', 'stop', 'plex_kept', 'not_watched', 'restore'].map(ok);
      const screen = (id, name) => ({ id: `lg-uuid:${id}`, kind: 'lg_tv', name, noPath: false, ways: [{ device: `lg-uuid:${id}`, kind: 'lg_tv', way: 'lg_plex', name }] });
      const run = (id, at, o = {}) => ({ at, end: 'done', plexBack: 'put_back', ratingKey: '27001', results: [{ device: `lg-uuid:${id}`, way: 'lg_plex', verdict: 'works', missing: [], unsure: [], steps: all }], ...o });
      return {
        '/api/selftest': selfTestView({
          screens: [screen('lg-living', 'Living room TV'), screen('lg-den', 'Den TV'), screen('lg-bedroom', 'Bedroom TV'), screen('lg-hall', 'Hall TV')],
          lasts: {
            'lg-uuid:lg-living': run('lg-living', now - 20 * 3600e3, { woke: [{ tv: 'uuid:lg-living', device: 'lg-uuid:lg-living', apps: ['cdp-30'] }] }),
            'lg-uuid:lg-den': run('lg-den', now - 3 * 86400e3, { woke: [{ tv: 'uuid:lg-den', device: 'lg-uuid:lg-den', apps: ['cdp-30'] }] }),
            'lg-uuid:lg-bedroom': run('lg-bedroom', now - 5 * 3600e3),
            'lg-uuid:lg-hall': run('lg-hall', now - 4 * 86400e3, { leftOver: [{ item: 'sound', device: 'lg-uuid:lg-hall', way: 'lg_plex' }, { item: 'plex', atSec: 300 }] }),
          },
        }),
        '/api/outcomes': { now, shownMs: 86_400_000, dismissed: { 'selftest:lg-uuid:lg-bedroom': now - 5 * 3600e3 } },
      };
    },
  },
  {
    name: 'settings/appletv-old',
    description: 'The Apple TV card days after its last orders (Nov 26: "On Nov 18 … restarted in the middle" and "Set up. Titles can now play directly on it." stood for a week): on the den box the order of 8 days ago, the check of 5 days ago with no answer and the AirPlay setup of 7 days ago are gone by their age, and its remote button says "Remote"; on the study box the play of 3 hours ago and the AirPlay test of 2 hours ago are shown, each with its "×"',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [
        APPLE_TV({ paired: true, pairedAt: now - 30 * 86400e3, check: { at: now - 5 * 86400e3, result: 'no_answer' }, act: { at: now - 8 * 86400e3, what: 'play', code: 'cut', after: null }, asked: { at: now - 9 * 86400e3, power: 'awake', plex: 'yes', plexAt: null }, plexKept: true, accounts: null }),
        APPLE_TV_2({ paired: true, pairedAt: now - 30 * 86400e3, check: { at: now - 6 * 86400e3, result: 'good' }, act: { at: now - 3 * 3600e3, what: 'play', code: 'playing', after: null }, plexKept: true, accounts: null }),
      ]),
      '/api/airplay': {
        boxes: {
          [APPLE_TV().id]: airView({ paired: 'pin', lastPair: { at: now - 7 * 86400e3, end: 'paired' } }),
          [APPLE_TV_2().id]: airView({ name: 'Study Apple TV', paired: 'pin', probe: { at: now - 2 * 3600e3, end: 'done', results: [{ test: 'apple', outcome: 'played', play: 200, asked: 0 }, { test: 'address', outcome: 'played', play: 200, asked: 2 }] } }),
        },
      },
    }),
  },
  {
    name: 'settings/selftest-putting-back',
    description: 'The card "Test every way to watch" after the ways were played, while Plex has not yet confirmed the test film\'s place back: the line says it puts back and tries again every minute; no Start, no Stop',
    route: '/settings',
    focus: 'selftest.title',
    overrides: () => ({
      '/api/selftest': selfTestView({ running: { screen: 'lg-uuid:lg-living', since: Date.now() - 600e3, at: 2, total: 2, way: null, device: null, step: null, results: [], phase: 'putting_back' } }),
    }),
  },
  {
    name: 'settings/selftest-running',
    description: 'The card "Test every way to watch" while a test runs: Google Cast on the living room TV, way 2 of 4, at its pause; the Stop button',
    route: '/settings',
    focus: 'selftest.title',
    overrides: () => ({
      '/api/selftest': selfTestView({ running: { screen: 'lg-uuid:lg-living', since: Date.now() - 150e3, at: 1, total: 4, way: 'cast', device: 'cast-c0ffee012345', step: 'pause', results: [] } }),
    }),
  },
  {
    name: 'settings/screen-path-by-hand',
    description: 'The Apple TV card when the TV\'s inputs cannot be read: one box set to HDMI 2 chosen by hand (said so on its row); one being set: the read failed because the TV is not paired with CineHarbor (the sentence says so and what to do), and HDMI 3 chosen by hand, with its note',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' } }), APPLE_TV_2()]),
      '/api/screen': screen({ switchers: [SWITCHER], paths: { [`atv-${APPLE_TV().id}`]: { tv: 'uuid:lg-living', input: 'HDMI_2', inputLabel: 'HDMI 2', byHand: true } } }),
      '/api/screen/inputs/uuid%3Alg-living': { inputs: null, why: 'not_paired' },
    }),
    steps: [{ click: 'screen.set', in: `[data-screen-path="atv-${APPLE_TV_2().id}"]` }, { wait: 300 }, { click: 'screen.readInputs' }, { wait: 500 }, { pick: 'HDMI_3' }],
  },
  {
    name: 'settings/screen-switchers',
    description: 'The HDMI switchers card: a switcher set by hand that feeds the living room TV\'s HDMI 4, its ports named with the devices on them (some not named), and its remote: port 2 was tapped, the line says the TV was turned on, its input chosen, and to set the switcher to port 2 by hand',
    route: '/settings',
    focus: 'screen.switchersTitle',
    overrides: ({ now }) => ({
      '/api/screen': screen({ switchers: [SWITCHER] }),
      [`POST /api/screen/switchers/${SWITCHER.id}/press/2`]: { ok: true, since: now },
      [`/api/screen/switchers/${SWITCHER.id}/walk`]: { walk: { at: now + 500, ms: 7000, port: 2, steps: [{ step: 'tv', end: 'woken' }, { step: 'input', end: 'switched' }, { step: 'switcher', end: 'manual' }] } },
    }),
    steps: [{ click: 'screen.portN', in: '[data-switcher-port="2"]' }, { wait: 2200 }],
  },
  {
    name: 'settings/screen-path-unreachable',
    description: 'The Apple TV card when the TV did not answer at its address (nor at a new one a search found): the sentence says to check that the TV is on, its "Turn on via Wi-Fi" / "LG Connect Apps" setting (General → Devices), and then to tap "Find LG TVs on the network" in Settings → TVs; or to choose the input by hand',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' } }), APPLE_TV_2()]),
      '/api/screen': screen({ switchers: [SWITCHER] }),
      '/api/screen/inputs/uuid%3Alg-living': { inputs: null, why: 'unreachable' },
    }),
    steps: [{ click: 'screen.set', in: `[data-screen-path="atv-${APPLE_TV_2().id}"]` }, { wait: 300 }, { click: 'screen.readInputs' }, { wait: 500 }],
  },
  {
    name: 'settings/screen-switchers-not-reached',
    description: 'The HDMI switchers card after a tap on port 2 when the TV was not reached at its address: the line says so, and under it what to check (the TV on, its "Turn on via Wi-Fi" / "LG Connect Apps" setting) and to tap "Find LG TVs on the network" in Settings → TVs',
    route: '/settings',
    focus: 'screen.switchersTitle',
    overrides: ({ now }) => ({
      '/api/screen': screen({ switchers: [SWITCHER] }),
      [`POST /api/screen/switchers/${SWITCHER.id}/press/2`]: { ok: true, since: now },
      [`/api/screen/switchers/${SWITCHER.id}/walk`]: { walk: { at: now + 500, ms: 35000, port: 2, steps: [{ step: 'tv', end: 'unreachable' }, { step: 'input', end: 'not_tried' }, { step: 'switcher', end: 'manual' }] } },
    }),
    steps: [{ click: 'screen.portN', in: '[data-switcher-port="2"]' }, { wait: 2200 }],
  },
  {
    name: 'settings/appletv-asked',
    description: 'The Apple TV card after "Ask the Apple TV", each answer in the past with its time: a box that was awake and has Plex; one that was asleep and that the asking woke, without Plex; one being asked now; one that refused the questions (the failure first, the older answer under it, with the day it is from); one that was awake and said nothing of its apps this time (Plex as it said earlier)',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [
        APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' }, asked: { at: now - 60e3, power: 'awake', woke: false, plex: 'yes', plexAt: null }, plexKept: true }),
        APPLE_TV_2({ paired: true, pairedAt: now - 9 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 120e3, power: 'asleep', woke: true, plex: 'no', plexAt: null } }),
        APPLE_TV({ id: '51d0e3aa0b77', name: 'Kitchen Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asking: true }),
        APPLE_TV_2({ id: '77aa01bb02cc', name: 'Loft Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 3 * 86400e3, power: 'awake', woke: false, plex: 'yes', plexAt: null }, plexKept: true, askFailed: 'questions_refused' }),
        APPLE_TV({ id: '99cc03dd04ee', name: 'Porch Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 300e3, power: 'awake', woke: false, plex: 'yes', plexAt: now - 3 * 86400e3 }, plexKept: true }),
      ]),
    }),
  },
  {
    name: 'settings/appletv-orders',
    description: 'The Apple TV card with the orders of slice 2: one box woken a moment ago (awake now, so only "Put to sleep" is offered) and what it then said; one being put to sleep; one asked to open Plex (that is all that is said of it); one that refused an order; one that was asked to wake and still says it is asleep, with Plex not known (so "Open Plex" asks to ask first); and the note that waking may turn the TV on',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [
        APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' }, asked: { at: now - 3600e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null }, plexKept: true, act: { at: now - 20e3, what: 'wake', code: 'done', after: 'awake' }, power: { at: now - 15e3, state: 'awake' } }),
        APPLE_TV_2({ paired: true, pairedAt: now - 9 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 3600e3, power: 'awake', woke: false, plex: 'yes', plexAt: null }, plexKept: true, acting: 'sleep' }),
        APPLE_TV({ id: '51d0e3aa0b77', name: 'Kitchen Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 7200e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null }, plexKept: true, act: { at: now - 600e3, what: 'plex', code: 'done', after: 'awake' }, power: { at: now - 595e3, state: 'awake' } }),
        APPLE_TV_2({ id: '77aa01bb02cc', name: 'Loft Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 7200e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null }, plexKept: true, act: { at: now - 300e3, what: 'wake', code: 'order_refused', after: 'asleep' } }),
        APPLE_TV({ id: '99cc03dd04ee', name: 'Porch Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, act: { at: now - 30e3, what: 'wake', code: 'done', after: 'asleep' }, power: { at: now - 25e3, state: 'asleep' } }),
      ]),
    }),
  },
  {
    name: 'settings/appletv-profiles',
    description: 'The Apple TV card with the profile for Plex (slice 3): a box whose profile is chosen, that was woken first and switched to it before Plex opened; one whose profile was switched but whose second request to open Plex was not taken (Plex may already be open); one whose profiles are not known yet (ask the Apple TV first); one whose chosen profile the box no longer lists (choose again)',
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => {
      const profiles = [{ key: 'a1b2c3d4e5f6', name: 'Den Profile' }, { key: 'b2c3d4e5f6a1', name: 'פרופיל אורחים' }, { key: 'c3d4e5f6a1b2', name: 'Kids Profile' }];
      return {
        '/api/appletvs': appleTvs(now, [
          APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' }, asked: { at: now - 3600e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null }, plexKept: true, accounts: profiles, profile: 'a1b2c3d4e5f6', act: { at: now - 20e3, what: 'plex', code: 'done', after: 'awake', profile: 'switched', wokeFirst: true }, power: { at: now - 15e3, state: 'awake' } }),
          APPLE_TV_2({ paired: true, pairedAt: now - 9 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 3600e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null }, plexKept: true, accounts: profiles.slice(0, 2), profile: 'b2c3d4e5f6a1', act: { at: now - 300e3, what: 'plex', code: 'plex_after_switch', after: 'awake', profile: 'switched' } }),
          APPLE_TV({ id: '51d0e3aa0b77', name: 'Kitchen Apple TV', paired: true, pairedAt: now - 2 * 86400e3, check: { at: now - 7200e3, result: 'good' }, accounts: null }),
          APPLE_TV({ id: '7c2e90d4a1f3', name: 'Bedroom Apple TV', paired: true, pairedAt: now - 6 * 86400e3, check: { at: now - 7200e3, result: 'good' }, asked: { at: now - 600e3, power: 'awake', woke: false, plex: 'yes', plexAt: null }, plexKept: true, accounts: profiles.slice(0, 1), profile: null, profileLost: now - 600e3 }),
        ]),
      };
    },
  },
  // The remotes of Settings (tv/googletv/remote.ts, tv/lgremote.ts; routes/remotes.ts). A made-up Google TV Streamer
  // in Devices at home, and the made-up LG TVs of the TV list.
  {
    name: 'settings/googletv-pair',
    description: "A Google TV Streamer's remote before it is paired, after the tap on \"Show a code on the TV\": the box for the six signs the TV shows, how long the code is still good, Pair (until six signs are typed) and Cancel",
    route: '/settings',
    focus: 'devices.title',
    overrides: ({ now }) => ({
      '/api/devices': GTV_DEVICES(now),
      '/api/googletvs': { paired: [], attempt: { id: GTV_KEY, phase: 'code', until: now + 150e3 }, ends: {}, remotes: {} },
    }),
    steps: [{ click: 'rc.open', section: 'devices.title' }, { wait: 500 }],
  },
  {
    name: 'settings/googletv-unpaired',
    description: "A Google TV Streamer's remote not paired yet, the last try having ended because the code's time ran out: what pairing is, in one sentence, the reason in plain words, and the button that shows a code on the TV",
    route: '/settings',
    focus: 'devices.title',
    overrides: ({ now }) => ({
      '/api/devices': GTV_DEVICES(now),
      '/api/googletvs': { paired: [], attempt: null, ends: { [GTV_KEY]: { end: 'took_too_long', at: now - 30e3 } }, remotes: {} },
    }),
    steps: [{ click: 'rc.open', section: 'devices.title' }, { wait: 500 }],
  },
  {
    name: 'settings/googletv-remote',
    description: "A paired Google TV Streamer's remote, like its own: Power, Input, Settings; the arrows around OK; Back and Home; rewind, play/pause, fast forward; volume down, mute, volume up; YouTube and Netflix; a box that types into the TV's search with Delete and Enter; then when it was paired, Pair again and Forget",
    route: '/settings',
    focus: 'devices.title',
    overrides: ({ now }) => ({
      '/api/devices': GTV_DEVICES(now),
      '/api/googletvs': { paired: [{ id: GTV_KEY, pairedAt: now - 3 * 86400e3 }], attempt: null, ends: {}, remotes: {} },
      [`POST /api/googletvs/${GTV_KEY}/remote/open`]: { ok: true },
    }),
    steps: [{ click: 'rc.open', section: 'devices.title' }, { wait: 500 }],
  },
  {
    name: 'settings/googletv-remote-refused',
    description: "A paired Google TV Streamer's remote after a tap the Streamer refused (it no longer knows this remote): the line under the keys says to pair it again",
    route: '/settings',
    focus: 'devices.title',
    overrides: ({ now }) => ({
      '/api/devices': GTV_DEVICES(now),
      '/api/googletvs': { paired: [{ id: GTV_KEY, pairedAt: now - 3 * 86400e3 }], attempt: null, ends: {}, remotes: {} },
      [`POST /api/googletvs/${GTV_KEY}/remote/open`]: { ok: true },
      [`POST /api/googletvs/${GTV_KEY}/remote/key`]: reply(409, { ok: false, error: 'refused' }),
    }),
    steps: [{ click: 'rc.open', section: 'devices.title' }, { wait: 400 }, { click: 'rc.gtv.key.home', in: '[data-gtv-remote]' }, { wait: 400 }],
  },
  {
    name: 'settings/lg-remote',
    description: "An LG TV's remote, like the LG app's: Turn off, Input, Settings, Quick settings; the arrows around OK; Back, Home, Exit; volume and channel up and down with Mute; the media keys; the four colour keys; Numbers, Apps, Info; the touch pad; a box that types into the TV",
    route: '/settings',
    focus: 'tvs.title',
    overrides: () => ({
      '/api/tvs': [TVS[0], { ...TVS[1], paired: false }],
      'POST /api/lgremote/1/open': { ok: true, screen: 'on' },
    }),
    steps: [{ click: 'rc.open', section: 'tvs.title' }, { wait: 500 }],
  },
  {
    name: 'settings/lg-remote-lists',
    description: "An LG TV's remote with the number keys open and its inputs listed by the TV's own names (English inside Hebrew), to pick one",
    route: '/settings',
    focus: 'tvs.title',
    overrides: () => ({
      '/api/tvs': [TVS[0], { ...TVS[1], paired: false }],
      'POST /api/lgremote/1/open': { ok: true, screen: 'on' },
      'POST /api/lgremote/1/inputs': { ok: true, inputs: [{ id: 'HDMI_1', label: 'Apple TV', connected: true }, { id: 'HDMI_2', label: 'Google TV Streamer', connected: true }, { id: 'HDMI_3', label: 'HDMI 3', connected: false }] },
    }),
    steps: [{ click: 'rc.open', section: 'tvs.title' }, { wait: 400 }, { click: 'rc.lg.key.numbers', in: '[data-lg-remote]' }, { click: 'rc.lg.key.inputs', in: '[data-lg-remote]' }, { wait: 400 }],
  },
  {
    name: 'settings/lg-remote-off',
    description: "An LG TV's remote when the TV does not answer: it says plainly that the TV is off or not on the home network, offers Turn on the TV (CineHarbor knows its network card) and Try again",
    route: '/settings',
    focus: 'tvs.title',
    overrides: () => ({
      '/api/tvs': [TVS[0], { ...TVS[1], paired: false }],
      'POST /api/lgremote/1/open': reply(502, { ok: false, error: 'tv_off', canWake: true }),
    }),
    steps: [{ click: 'rc.open', section: 'tvs.title' }, { wait: 500 }],
  },
  {
    name: 'settings/devices',
    description: "Devices at home (devices-2): by kind, each with a small heading (Apple TV, Google Cast, LG TVs, other TVs with AirPlay, speakers), each row its kind in words and what is true today: an Apple TV that plays directly, one still to set up for AirPlay (with the way to its card), a Google TV Streamer, a Chromecast, a screen with Google Cast (its own screen: no \"Connected to\", which the Streamer has), an LG TV CineHarbor controls that also answers Google Cast, an LG TV not seen now, a TV of another maker, a HomePod and a Google Cast speaker; names in English inside Hebrew",
    route: '/settings',
    focus: 'devices.title',
    overrides: ({ now }) => ({
      '/api/devices': {
        devices: [
          { key: 'a1', kind: 'apple_tv', group: 'apple_tv', label: 'apple_tv', product: null, name: 'Study Apple TV', model: 'AppleTV14,1', today: ['apple_tv_control', 'airplay_play'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'a7', kind: 'apple_tv', group: 'apple_tv', label: 'apple_tv', product: null, name: 'Den Apple TV', model: 'AppleTV11,1', today: ['airplay_setup'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'c0ffee012345', kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Google TV Streamer', name: 'Living Room TV', model: 'Google TV Streamer', today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'a8', kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Chromecast', name: 'Attic TV', model: 'Chromecast', today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 },
          // A tablet is its own screen (backlog item 8): no "Connected to" on its row; the Streamer above has it.
          { key: 'ab12cd34ef56', kind: 'cast_tv', group: 'cast', label: 'cast_screen', product: null, name: 'Kitchen Screen', model: 'Pixel Tablet', ownScreen: true, today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'a2', kind: 'lg', group: 'lg', label: 'lg', product: null, name: 'Den TV', model: 'OLED55C2', today: ['lg_control', 'cast_also'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'a6', kind: 'lg', group: 'lg', label: 'lg', product: null, name: 'Study TV', model: null, today: ['lg_control'], seenNow: false, lastSeen: now - 30 * 60_000 },
          { key: 'a10', kind: 'airplay_tv', group: 'airplay_tv', label: 'airplay_tv', product: null, name: 'Guest Room TV', model: 'XR55A80L', today: ['airplay_not'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'a5', kind: 'cast_audio', group: 'speaker', label: 'speaker', product: null, name: 'Bedroom Speaker', model: 'Nest Audio', today: ['sound_only'], seenNow: true, lastSeen: now - 20_000 },
          { key: 'a4', kind: 'airplay_audio', group: 'speaker', label: 'speaker', product: null, name: 'Kitchen Speaker', model: 'AudioAccessory5,1', today: ['sound_only'], seenNow: true, lastSeen: now - 20_000 },
        ],
        searching: false,
        searchedAt: now - 20_000,
        failed: false,
        now,
      },
    }),
  },
  {
    name: 'settings/appletv-remote',
    description: "The Apple TV card with its remote open (slice 3, pass 2): arrows around OK, then Back, Home and Play/Pause, each key one tap; the Remote button is marked while it is open",
    route: '/settings',
    focus: 'atv.title',
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, check: { at: now - 3600e3, result: 'good' }, asked: { at: now - 3600e3, power: 'awake', woke: false, plex: 'yes', plexAt: null }, plexKept: true, accounts: null, power: { at: now - 15e3, state: 'awake' } })]),
      [`POST /api/appletvs/${APPLE_TV().id}/remote/open`]: { ok: true },
    }),
    steps: [{ click: 'atv.remoteOpen', section: 'atv.title' }, { wait: 400 }],
  },
  // The pairing dialog. The tap on Pair is answered by Core at once with the try it started (`startPair`); the
  // list then says how far that try is.
  {
    name: 'settings/appletv-code',
    description: 'The pairing dialog after a tap on Pair, when the code is on the TV: four boxes for its digits, how long the code is still good, Cancel and Pair',
    route: '/settings',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ pairing: { try: 'c0ffee01', state: 'code', since: now - 19_000, until: now + 161_000 } }), APPLE_TV_2()], { pairing: { box: '3f9a12c07b55', state: 'code', since: now - 19_000, until: now + 161_000 } }),
    }),
    steps: [{ scrollTo: 'atv.title' }, { click: 'atv.typeCode' }, { waitFor: 'atv.code' }, { wait: 300 }],
  },
  {
    name: 'settings/appletv-wrong-code',
    description: 'The pairing dialog after a code that did not match: what happened, and a button to try again (the TV then shows a new code)',
    route: '/settings',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ last: { try: 'c0ffee01', end: 'failed', error: 'wrong_code', at: now - 4000 } }), APPLE_TV_2()]),
      'POST /api/appletvs/3f9a12c07b55/pair': { ok: true, try: 'c0ffee01', state: 'asking', joined: false },
    }),
    steps: [{ scrollTo: 'atv.title' }, { click: 'atv.pair', in: '[data-atv-box]' }, { waitFor: 'atv.err.wrong_code' }],
  },
  {
    name: 'settings/appletv-done',
    description: 'The pairing dialog when the pairing worked: "Paired", and Close',
    route: '/settings',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/appletvs': appleTvs(now, [APPLE_TV({ paired: true, pairedAt: now - 3000, check: { at: now - 1000, result: 'good' }, last: { try: 'c0ffee01', end: 'paired', at: now - 3000 } }), APPLE_TV_2()]),
      'POST /api/appletvs/3f9a12c07b55/pair': { ok: true, try: 'c0ffee01', state: 'asking', joined: false },
    }),
    steps: [{ scrollTo: 'atv.title' }, { click: 'atv.pairAgain', in: '[data-atv-box]' }, { waitFor: 'atv.done' }],
  },
  // Punctuation in Hebrew subtitles (web/src/components/SubtitleMarks.tsx; Core's answers as `view` in
  // routes/submarks.ts gives them): the marks on with every file done, a whole pass at work, a pass that waits for a
  // viewing, the marks off, and the question asked before they are taken out.
  ...(() => {
    const marks = (o = {}) => ({ mode: 'wrap', phase: 'idle', done: null, total: null, waiting: null, last: null, ...o });
    const lastOf = (now, o = {}) => ({ at: now - 3 * 3600e3, listed: 1327, files: 1284, skipped: 0, away: 0, failed: 0, later: 0, ...o });
    const card = (name, description, answer, more = {}) => ({ name, description, route: '/settings', focus: 'subs.marks.title', overrides: ({ now }) => ({ '/api/subtitles/marks': answer(now) }), ...more });
    return [
      card('settings/marks-on', 'Punctuation in Hebrew subtitles, switched on and done: how many files are marked, how many were left as they are and why, how many wait for a disk, and the button that takes the marks out', (now) => marks({ last: lastOf(now, { skipped: 7, away: 36 }) })),
      card('settings/marks-running', 'The same card while a whole pass is at work: how many files of how many', () => marks({ phase: 'running', done: 412, total: 1327 })),
      card('settings/marks-waiting-viewing', 'The same card while the pass waits because somebody is watching: why it waits and until when', () => marks({ phase: 'running', done: 412, total: 1327, waiting: 'viewing' })),
      card('settings/marks-waiting-stopped', 'The same card while the pass waits because subtitles are stopped (a library copy, the engines held)', () => marks({ phase: 'running', done: 0, total: null, waiting: 'stopped' })),
      card('settings/marks-list-unread', 'The same card while the list of subtitle files cannot be read: said in plain words, with no progress line that would be untrue', () => marks({ phase: 'running', done: 0, total: null, waiting: 'list' })),
      card('settings/marks-list-short', 'The same card while the subtitle engine lists far fewer titles than the library holds: said in plain words, and the pass is not called done', () => marks({ phase: 'running', done: 0, total: null, waiting: 'short' })),
      card('settings/marks-disk-silent', 'The same card while a library disk that is connected does not answer in time (it sleeps, or hangs): said in plain words, and that it is tried again', () => marks({ phase: 'running', done: 0, total: null, waiting: 'disk' })),
      card('settings/marks-none', 'A library with no Hebrew subtitle file: said as that, not as "0 files are marked"', (now) => marks({ last: lastOf(now, { listed: 0, files: 0 }) })),
      card('settings/marks-off', 'The marks switched off and taken out of every file: what that means on the TV, and "Mark again"', (now) => marks({ mode: 'off', last: lastOf(now) })),
      card('settings/marks-off-running', 'The marks being taken out: how many files of how many', () => marks({ mode: 'off', phase: 'running', done: 880, total: 1327 })),
      card('settings/marks-off-question', 'The question asked before the marks are taken out of all subtitles: what it will do on the TV, and the two answers by name', (now) => marks({ last: lastOf(now) }), { fullPage: false, steps: [{ click: 'subs.marks.off' }, { wait: 500 }] }),
    ];
  })(),
  { name: 'settings/telegram', description: 'The Telegram card of a connected install, with its five switches and what each covers', route: '/settings', focus: 'telegram.title', overrides: {} },
  {
    name: 'settings/language-switched',
    description: "Right after a tap on the menu's language button (on a phone: \"More\", then its language row): the page is in the other language, and Settings is still marked in sight in the menu",
    route: '/settings',
    fullPage: false,
    steps: [{ click: 'nav.more', only: 'phone' }, { wait: 500, only: 'phone' }, { click: 'common.language' }, { wait: 600 }],
    overrides: {},
  },
  { name: 'settings/disks', description: 'Two library disks; new items go to the second', route: '/settings', focus: 'disks.title', overrides: { '/api/library-disks': twoDisks() } },
  {
    // Each disk's own downloads (docs 6.25): Core's rows carry `downloads` and `parked` (LibraryDisks.list).
    name: 'settings/disks-downloads-states',
    description: "Four library disks, one per downloads state: being checked (parked for its link proof), one test film, no new titles, stopping",
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      '/api/library-disks': disks({
        newItemsDisk: 'main',
        disks: [
          mainDisk({ downloads: 'on', parked: null }),
          second({ slug: 'birch', name: 'Birch', root: '/Volumes/Birch/CineHarbor', fsType: 'hfs', sizeBytes: 24e12, freeBytes: 23.9e12, movies: 0, shows: 0, itemsBytes: 0, downloads: 'on', parked: 'link-proof' }),
          second({ slug: 'cedar', name: 'Cedar', root: '/Volumes/Cedar/CineHarbor', fsType: 'hfs', sizeBytes: 24e12, freeBytes: 23.8e12, movies: 1, shows: 0, itemsBytes: 30 * GB, downloads: 'on', parked: 'films-only' }),
          second({ slug: 'oak', name: 'Oak', root: '/Volumes/Oak/CineHarbor', fsType: 'hfs', sizeBytes: 24e12, freeBytes: 20e12, movies: 40, shows: 3, itemsBytes: 4e12, downloads: 'closed', parked: null }),
          second({ downloads: 'draining', parked: 'draining' }),
        ],
      }),
    },
  },
  // Stage (b) of the disk placement (docs 6.25): a disk takes downloads for real; the help and Automatic say "among
  // those that take downloads", and the disk's row has "Stop downloads to this disk".
  ...(() => {
    const card = () =>
      disks({
        newItemsDisk: 'auto',
        placementOpen: true,
        newItemsLast: { slug: 'birch', name: 'Birch', at: new Date(Date.now() - 25 * 60_000).toISOString(), kind: 'tv' },
        disks: [
          mainDisk({ downloads: 'on', parked: null, freeBytes: 6.2e12 }),
          second({ slug: 'birch', name: 'Birch', root: '/Volumes/Birch/CineHarbor', fsType: 'hfs', sizeBytes: 24e12, freeBytes: 23.1e12, movies: 3, shows: 4, itemsBytes: 700 * GB, downloads: 'on', parked: null }),
          second({ slug: 'cedar', name: 'Cedar', root: '/Volumes/Cedar/CineHarbor', fsType: 'hfs', sizeBytes: 24e12, freeBytes: 24e12, movies: 0, shows: 0, itemsBytes: 0 }),
        ],
      });
    return [
      { name: 'settings/disks-stage-b', description: 'Stage (b): new titles go to the disk with the most room among those that take downloads; Birch takes downloads and can be stopped', route: '/settings', focus: 'disks.title', overrides: { '/api/library-disks': card() } },
      {
        name: 'settings/disks-stop-downloads-ask',
        description: 'Stage (b): the question after a tap on "Stop downloads to this disk"',
        route: '/settings',
        focus: 'disks.title',
        steps: [{ click: 'disks.stopDownloads', section: 'disks.title' }, { wait: 400 }],
        overrides: { '/api/library-disks': card() },
      },
      {
        // While new items are Automatic, each disk's button says it replaces Automatic, and asks first (in the row).
        name: 'settings/disks-only-here-ask',
        description: 'Stage (b), new items Automatic: the question in Birch\'s row after a tap on "Only here (instead of automatic)"',
        route: '/settings',
        focus: 'disks.title',
        steps: [{ click: 'disks.onlyHere', in: 'li:has([data-only-here="birch"])' }, { wait: 400 }],
        overrides: { '/api/library-disks': card() },
      },
    ];
  })(),
  {
    name: 'settings/disks-auto',
    description: 'Three library disks; new titles go automatically to the one with the most room, and the last one went to "Archive 16"',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      '/api/library-disks': twoDisks({
        disks: [mainDisk(), second(), second({ slug: 'archive-16', name: 'Archive 16', root: '/Volumes/Archive 16/CineHarbor', fsType: 'apfs', sizeBytes: 16e12, freeBytes: 11.2e12, hardlinks: true, movies: 120, shows: 31 })],
        newItemsDisk: 'auto',
        newItemsLast: { slug: 'archive-16', name: 'Archive 16', at: new Date(Date.now() - 40 * 60_000).toISOString(), kind: 'movie' },
      }),
    },
  },
  // A library disk's new name, from its row (core/src/system/diskrename.ts): the button on each row, the sheet, and the
  // row's line in each state of a rename (Core's `rename` record, names only, and `renameRows`).
  ...(() => {
    const rows = (o = {}) => [
      { slug: 'main', uuid: 'A1B2C3D4-0000-4000-8000-00000000000A', canRename: true, why: null, ...o },
      { slug: 'fast-ssd', uuid: null, canRename: false, why: 'format_not_supported' },
    ];
    const rec = (now, o = {}) => ({ id: 'r1', which: 'main', fromName: 'Library Disk', toName: 'Alder', phase: 'stopping', phaseAt: now - 2 * 60_000, at: now - 3 * 60_000, ...o });
    const card = (now, rename, o = {}) => ({ '/api/library-disks': twoDisks({ rename, renameRows: rows(o) }) });
    const open = [{ click: 'libraryDisks.rename.button', section: 'disks.title' }, { wait: 400 }];
    return [
      {
        name: 'settings/disks-rename-sheet',
        description: 'The "Change name" sheet of the main disk: its name now, the field, the rules, what will happen (downloads stop for a few minutes, Plex finds the titles again, nothing moved), and the buttons; the second disk (exFAT) says why it cannot be renamed',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, null),
        steps: open,
      },
      {
        // A sleeping disk whose id read timed out just now: Core sends no id and no reason; the row says nothing and the
        // button stays on (Core reads the id at the tap).
        name: 'settings/disks-rename-id-not-read',
        description: 'The main disk\'s id was not read just now (asleep): no line under its row, "Change name" still on',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, null, { uuid: null, canRename: true, why: null }),
      },
      {
        name: 'settings/disks-rename-sheet-rule',
        description: 'A name the rules refuse, typed: "Alder/1" — the sheet says which rule, and the button stays off',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, null),
        steps: [...open, { fill: 'Alder/1', into: '[data-rename-name]' }],
      },
      {
        name: 'settings/disks-rename-sheet-refused',
        description: 'Core refused the tap: another disk already has this name (the sheet stays open and says so)',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => ({ ...card(now, null), 'POST /api/library-disks/name': reply(409, { error: 'name_taken' }) }),
        steps: [...open, { fill: 'Alder', into: '[data-rename-name]' }, { click: 'libraryDisks.rename.go' }, { wait: 400 }],
      },
      {
        name: 'settings/disks-rename-running',
        description: 'A rename getting ready: the row says downloads stop for a few minutes, and no "Change name" button meanwhile',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now)),
      },
      {
        name: 'settings/disks-rename-away',
        description: 'The disk dropped off after the rename was sent: the row says to connect it, the change goes on by itself, downloads stopped until then',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'renaming', waitDisk: { since: now - 10 * 60_000 } })),
      },
      {
        name: 'settings/disks-rename-plex-scan',
        description: "Plex scanning the disk under its new name (the owner's case, Nov 26): only its percent and since when, no count of titles (they are counted by the check at the end)",
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'plex_scan', scanFrom: now - 40 * 60_000, scanned: { done: 0, total: 4471, pct: 87, at: now - 60_000 } })),
      },
      {
        name: 'settings/disks-rename-plex-old',
        description: 'The titles checked after the scan, all kept: the row says "4471 of 4471 titles kept" and that the old folder is being removed',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'plex_old', scanFrom: now - 90 * 60_000, scanned: { done: 4471, total: 4471, pct: 100, at: now - 60_000, checked: true } })),
      },
      {
        name: 'settings/disks-rename-asked',
        description: 'Plex has not found every title after six hours: the row asks, with "Keep waiting" and "Put everything back"',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'plex_scan', askedAt: now - 5 * 60_000, scanFrom: now - 6.2 * 3600e3, scanned: { done: 3050, total: 3100, pct: 100, at: now - 60_000, checked: true } })),
      },
      {
        name: 'settings/disks-rename-asked-back',
        description: 'On the way back, Plex has not found every title under the old name after six hours: the row asks, with "Keep waiting" and "Finish without them" (what that may cost)',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'undoing', undoStep: 'plex_back', why: 'owner_asked', askedAt: now - 5 * 60_000, backScanAt: now - 6.1 * 3600e3, backMissing: 12 })),
      },
      {
        name: 'settings/disks-rename-closed',
        description: 'A Core that has not opened the rename yet (each row says not_open_yet): no "Change name" button and no reason line on any row',
        route: '/settings',
        focus: 'disks.title',
        overrides: () => ({ '/api/library-disks': twoDisks({ rename: null, renameRows: [{ slug: 'main', uuid: null, canRename: false, why: 'not_open_yet' }, { slug: 'fast-ssd', uuid: null, canRename: false, why: 'not_open_yet' }] }) }),
      },
      {
        name: 'settings/disks-rename-done',
        description: 'A rename that ended well: the disk is called "Alder" now, nothing moved, Plex kept what was watched, "3100 of 3100 titles kept"; "Change name" is back',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => ({ '/api/library-disks': twoDisks({ disks: [{ ...twoDisks().disks[0], name: 'Alder', root: '/Volumes/Alder/CineHarbor' }, twoDisks().disks[1]], rename: rec(now, { phase: 'done', endedAt: now - 10 * 60_000, scanned: { done: 3100, total: 3100, pct: 100, at: now, checked: true } }), renameRows: rows() }) }),
      },
      {
        name: 'settings/disks-rename-undone',
        description: 'A rename that turned back (Plex made titles again): everything as before, the old name, why, and what to do',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'undone', why: 'plex_made_again', endedAt: now - 10 * 60_000 })),
      },
      {
        name: 'settings/disks-rename-failed',
        description: 'The way back stopped on a folder left on the Mac: what to do, that downloads run again, and "Try again"',
        route: '/settings',
        focus: 'disks.title',
        overrides: ({ now }) => card(now, rec(now, { phase: 'failed', undoStep: 'rename', blockedBy: 'name_folder_left', engineHold: false })),
      },
    ];
  })(),
  {
    name: 'settings/disks-moves-ended',
    description: 'Moves that ended, as Core still says them: two that did not finish and one that ended well, each naming the disk by its name, each with an "x" that closes its line',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({
        moves: [
          { id: 'm1', kind: 'movie', ids: [1, 2, 3], titles: ['Alder', 'Birch', 'Cedar'], to: 'fast-ssd', toName: 'Fast SSD', bytes: 90e9, startedAt: now - 30 * 3600e3, finishedAt: now - 26 * 3600e3, problem: 'interrupted', left: 423, half: ['Alder (2019)', 'Birch (2021)'] },
          { id: 'm2', kind: 'tv', ids: [4, 5], titles: ['Dogwood', 'Elm'], to: 'fast-ssd', toName: 'Fast SSD', bytes: 40e9, startedAt: now - 29 * 3600e3, finishedAt: now - 26 * 3600e3, problem: 'interrupted', left: 101 },
          { id: 'm3', kind: 'movie', ids: [6, 7], titles: ['Fir', 'Gum'], to: 'fast-ssd', toName: 'Fast SSD', bytes: 30e9, startedAt: now - 3 * 3600e3, finishedAt: now - 2 * 3600e3 },
        ],
      }),
    }),
  },
  // Plex still lists a folder on a disk that is gone, in both libraries (core/src/plex/gonefolders.ts; the owner's
  // Nov 21 reports): a line on the Library disks card with "Remove it from Plex" for each (the folder as Plex lists it).
  {
    name: 'settings/disks-plex-gone',
    description: 'Plex still looks in a folder on a disk that is gone: two folders (films and shows) on the Library disks card, each with "Remove it from Plex"',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      '/api/library-disks': twoDisks(),
      '/api/library-disks/plex-gone': {
        state: 'found',
        folders: [
          { section: '1', sectionTitle: 'Movies', kind: 'movie', folder: '/Volumes/Old Disk/CineHarbor/Movies', disk: 'Old Disk' },
          { section: '2', sectionTitle: 'TV Shows', kind: 'show', folder: '/Volumes/Old Disk/CineHarbor/TV', disk: 'Old Disk' },
        ],
      },
    },
  },
  // Move everything from the main disk while a film and a show play: the rest moves, the two that play wait for their
  // viewings (LibraryDisks.moveAll, `moveWaits` of the disks' list), one where Plex says the TV, one Core cannot tell.
  {
    name: 'settings/disks-move-waits',
    description: 'Two moves of titles that play wait for their viewing in the Library disks card: one on a named TV, one where Core cannot tell who watches; each with Cancel',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({
        moveWaits: {
          waiting: [
            { id: 'w1', kind: 'movie', ids: [7], titles: ['The Salt Road'], to: 'fast-ssd', at: now - 4 * 60e3, tv: 'Den TV', clearSince: null },
            { id: 'w2', kind: 'tv', ids: [42, 43], titles: ['The Lighthouse Keepers', 'Kibbutz Summer'], to: 'fast-ssd', at: now - 4 * 60e3, tv: null, unknown: true, clearSince: null },
          ],
          ended: [],
        },
      }),
    }),
  },
  // "How much space does the library need?" with two library disks (core/src/system/shrink.ts, one analysis per disk):
  // the second disk chosen, its own result, and a group of what could move to the main disk, which has room.
  {
    name: 'settings/library-size-disks',
    description: 'The library size analysis with two library disks: the disk picker (used of size), the second disk\u2019s result, and "could move to" the main disk where there is room',
    route: '/settings',
    focus: 'shrink.title',
    overrides: ({ now }) => {
      const GB = 1e9;
      const item = (title, gb, saving = gb, detail) => ({ title, bytes: gb * GB, saving: saving * GB, ...(detail ? { detail } : {}) });
      const fast = {
        at: new Date(now - 20 * 60e3).toISOString(),
        tookSeconds: 140,
        disk: { slug: 'fast-ssd', name: 'Fast SSD', mount: '/Volumes/Fast SSD', sizeBytes: 4e12, usedBytes: 1.14e12 },
        breakdown: [{ path: '/Volumes/Fast SSD/CineHarbor/TV', bytes: 0.7e12 }, { path: '/Volumes/Fast SSD/CineHarbor/Movies', bytes: 0.4e12 }],
        // A second disk's analysis has none of the downloads folder's groups (that folder is on the main disk).
        categories: [
          { key: 'duplicates', kind: 'lossless', saving: 0, items: [] },
          { key: 'moveTo', kind: 'move', saving: 412 * GB, to: { slug: 'main', name: 'Library Disk', roomBytes: 430 * GB }, items: [item('The Lighthouse Keepers', 260), item('The Salt Road (2024)', 92), item('Paper Lanterns (2022)', 60)] },
          { key: 'oversized', kind: 'replace', saving: 41 * GB, items: [item('Night Ferry to Haifa (2023)', 49, 41, 'Remux-2160p')] },
          { key: 'moviesTo1080', kind: 'replace', saving: 0, items: [] },
          { key: 'tvTo1080', kind: 'replace', saving: 0, items: [] },
          { key: 'watchedMovies', kind: 'archive', saving: 35 * GB, items: [item('The Quiet Orchard (2021)', 35, 35, 'watched 2026-03-02')] },
          { key: 'watchedSeasons', kind: 'archive', saving: 0, items: [] },
          { key: 'tvShows', kind: 'info', saving: 0, items: [item('The Lighthouse Keepers', 260, 0, '12/40 episodes watched')] },
        ],
        protectedCount: 3,
        notes: ['the downloads folder is on the main library disk: not counted here'],
      };
      return {
        '/api/library-disks': twoDisks(),
        '/api/library-size?disk=fast-ssd': { running: false, result: fast },
        '/api/library-size?disk=main': { running: false, result: null },
      };
    },
    steps: [{ pick: 'fast-ssd' }, { wait: 600 }],
  },
  // The engines did not say what is on each disk (GET /api/library-disks, core/src/system/librarydisks.ts list):
  // the counts last seen with one line that says so, or, with nothing seen since Core started, no count at all.
  {
    name: 'settings/disks-items-from-before',
    description: 'Two library disks while the engines do not answer: the counts as last seen, and one line above the disks says the list is from before',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({ '/api/library-disks': twoDisks({ itemsNotKnown: true, itemsSeenAt: new Date(now - 4 * 60e3).toISOString() }) }),
  },
  {
    name: 'settings/disks-items-not-known',
    description: 'Two library disks while the engines have not answered since Core started: "Unknown right now" in place of each count, and no button to remove the second disk as an empty one',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': disks({ disks: [{ ...mainDisk(), movies: 0, shows: 0, itemsBytes: 0 }, { ...second(), movies: 0, shows: 0, itemsBytes: 0 }], newItemsDisk: 'fast-ssd', itemsNotKnown: true, itemsSeenAt: null }) },
  },
  // macOS still indexes a library disk (GET /api/library-disks/indexing, core/src/system/spotlight.ts indexingStates).
  ...[
    ['settings/disks-indexing', 'macOS still indexes two library disks that have the app\'s marker: it was asked to leave them alone, from their next connection; the button that asks with the password', []],
    [
      'settings/disks-indexing-refused',
      'After "Stop indexing on the disks" that macOS refused: which disks, that it stops by itself at the next connection, where macOS\'s answer is; the way by hand below, as before',
      [{ click: 'disks.indexingStop', section: 'disks.title' }, { wait: 800 }],
    ],
  ].map(([name, description, steps]) => {
    // The try turned indexing off on the first disk only.
    let tried = false;
    const row = (name, device, indexing) => ({ name, mount: `/Volumes/${name}`, device, indexing, marker: true, markerSince: 1763229851000, raw: `/Volumes/${name}: Indexing ${indexing === 'on' ? 'enabled' : 'and searching disabled'}.` });
    return {
      name,
      description,
      route: '/settings',
      focus: 'disks.title',
      overrides: {
        '/api/library-disks': twoDisks({ disks: [mainDisk(), second({ slug: 'library-2', name: 'Library 2', root: '/Volumes/Library 2/CineHarbor', fsType: 'apfs' })], newItemsDisk: 'main' }),
        '/api/library-disks/indexing': () => [row('Library Disk', '/dev/disk4s1', tried ? 'off' : 'on'), row('Library 2', '/dev/disk5s2', 'on')],
        // routes/disks.ts: the names only; what macOS said stays in Core's log.
        ...(steps.length ? { 'POST /api/library-disks/indexing/stop': () => ((tried = true), { ok: false, error: 'still_on: Library 2', disks: ['Library Disk'] }) } : {}),
      },
      steps,
    };
  }),
  {
    name: 'settings/disks-holds-library',
    description: 'A disk that holds a library already (the old disk of a library move) says why it cannot be added, in place of Add; a fresh SSD can be added',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      // LibraryDisks.list candidates: holdsLibrary is read from the disk's CineHarbor folder; `reason` is why Add refuses it
      // (its volume id was read and is on no file, so the copy's own reason).
      '/api/library-disks': disks({
        candidates: [
          { name: 'Library Disk old', mount: '/Volumes/Library Disk old', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: null, reason: 'disk_has_library' },
          { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.99e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null },
        ],
      }),
    },
  },
  {
    name: 'settings/disks-unmounted',
    description: 'Two disks are plugged in but not mounted, one of them with no name: each has Connect',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      // LibraryDisks.unmounted (Unmounted in core/src/system/disks.ts): the device, its name (null: none), its volume id, size and format.
      '/api/library-disks/unmounted': [
        { device: 'disk8s2', name: 'Library Disk old', uuid: '0A1B2C3D-0000-4000-8000-00000000000B', sizeBytes: 24e12, fsType: 'exfat' },
        { device: 'disk9s1', name: null, uuid: '0A1B2C3D-0000-4000-8000-00000000000C', sizeBytes: 4e12, fsType: 'apfs' },
      ],
    },
  },
  {
    name: 'settings/disks-connected',
    description: 'After Connect on a plugged-in disk: it is connected, and now among the disks that can be added (with its reason, as it holds a library)',
    route: '/settings',
    focus: 'disks.title',
    overrides: () => {
      let done = false;
      const old = { name: 'Library Disk old', mount: '/Volumes/Library Disk old', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: null, reason: 'disk_has_library' };
      return {
        '/api/library-disks/unmounted': () => (done ? [] : [{ device: 'disk8s2', name: 'Library Disk old', uuid: '0A1B2C3D-0000-4000-8000-00000000000B', sizeBytes: 24e12, fsType: 'exfat' }]),
        '/api/library-disks': () => disks({ candidates: done ? [old] : [] }),
        // routes/disks.ts: { ok: true, name } once the Mac mounted it.
        'POST /api/library-disks/connect': () => ((done = true), { ok: true, name: 'Library Disk old' }),
      };
    },
    steps: [{ click: 'disks.connect', section: 'disks.title' }, { wait: 800 }],
  },
  {
    name: 'settings/disks-format-names',
    description: "The two sentences that name the Mac format (an exFAT disk's note, and the reason in place of Add): the format's name reads in its own order",
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      '/api/library-disks': disks({
        candidates: [
          { name: 'Library Disk old', mount: '/Volumes/Library Disk old', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: null, reason: 'disk_has_library' },
          { name: 'Spare Disk', mount: '/Volumes/Spare Disk', fsType: 'exfat', freeBytes: 7.9e12, sizeBytes: 8e12, holdsLibrary: false, sameNameAs: null, reason: null },
        ],
      }),
    },
  },
  // Connect on a library disk (core/src/system/librarydisks.ts connect): it is mounted, and Core's `next` says what
  // starts the engines now (only when it is true), or `enginesStopped` that another disk keeps them stopped; Stop
  // everything still refuses it. `more`: the answers of the rest of the page in that world.
  ...[
    [
      'settings/disks-connect-library-reconnect',
      'Connect on the library disk that was disconnected on purpose: it is connected, press "Connected, start everything" (the button above)',
      () => ({ ok: true, name: 'Fast SSD', next: 'reconnect' }),
      'Fast SSD',
      // Core keeps the disconnect's record until "Connected, start everything", and the engines are held for it. Once the
      // Mac mounted it, the disk's row says it is connected.
      ({ now }, isMounted) => ({
        '/api/library-disks': () => twoDisks({ disks: [mainDisk(), second({ mounted: isMounted() })], disconnected: { slug: 'fast-ssd', name: 'Fast SSD', at: now - 600e3, stage: 'stopped' } }),
        '/api/stack/status': held('disk_disconnected:fast-ssd'),
      }),
    ],
    ['settings/disks-connect-library-engines', 'Connect on the only library disk the engines wait for: it is connected, the engines start by themselves within a minute', () => ({ ok: true, name: 'Fast SSD', next: 'engines' })],
    [
      'settings/disks-connect-library-engines-stopped',
      'Connect on the library disk while another disk holds its place: it is connected, and the engines are still stopped (the details on the Download engines card); the disk itself, mounted as "Library Disk 1", is named as the library disk among the disks to add, never told to be erased',
      () => ({ ok: true, name: 'Library Disk', enginesStopped: true }),
      'Library Disk',
      // Once mounted, the library disk comes up as "Library Disk 1" (the other disk holds its name): LibraryDisks.list
      // offers it among the disks to add, with Core's reason that its volume id is the library disk's on file.
      (_ctx, isMounted) => ({
        '/api/stack/status': otherDisk(),
        '/api/library-disks': () =>
          disks({
            candidates: isMounted()
              ? [{ name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_is_library' }]
              : [],
          }),
      }),
    ],
    ['settings/disks-connect-refused', 'Connect while "Stop everything" is on: refused, with what to do', reply(400, { error: 'stop_everything_on' })],
    ['settings/disks-connect-checking', 'Connect on a large disk the Mac checks for longer than the mount\'s minute: it connects by itself, look again in a few minutes', reply(400, { error: 'mount_checking' })],
  ].map(([name, description, answer, diskName = 'Fast SSD', more]) => ({
    name,
    description,
    route: '/settings',
    focus: 'disks.title',
    overrides: (ctx) => {
      // A disk the Mac mounted leaves the list (the page reads it again after the answer).
      let mounted = false;
      const row = { device: 'disk8s2', name: diskName, uuid: '0A1B2C3D-0000-4000-8000-00000000000D', sizeBytes: 4e12, fsType: 'apfs' };
      return {
        ...(more ? more(ctx, () => mounted) : {}),
        '/api/library-disks/unmounted': () => (mounted ? [] : [row]),
        'POST /api/library-disks/connect': typeof answer === 'function' && !answer.length ? () => ((mounted = true), answer()) : answer,
      };
    },
    // In the list of disks to connect: "Connected, start everything" above has the same word in English.
    steps: [{ click: 'disks.connect', section: 'disks.unmountedTitle' }, { wait: 800 }],
  })),
  {
    name: 'settings/disks-same-name',
    description: 'An empty disk named like the library disk (the Mac mounted it as "Library Disk 1") says why it cannot be added, in place of Add, and its row gives it another name (nothing sends to Finder); a fresh SSD can be added',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      // LibraryDisks.list candidates: sameNameAs is the library disk's name it is named like; its id said, every library
      // disk's id on file and its own none of them: `renameTo`, the name Core gives it (eighth pass, N2).
      '/api/library-disks': disks({
        candidates: [
          { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: 'Library Disk', reason: 'disk_same_name', renameTo: 'Library Disk old' },
          { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.99e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null },
        ],
      }),
    },
  },
  {
    name: 'settings/disks-id-unknown',
    description: 'A disk whose volume id the Mac did not say at this read (it cannot be told from the library disk): no Add, no button and no advice to erase or rename it, only that CineHarbor checks again by itself (the list asks the Mac again at its next read); a fresh SSD can be added',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      // LibraryDisks.list candidates: the Mac did not answer for the first disk's id, so Core's reason is disk_unknown,
      // whatever its folders hold and whatever its name.
      '/api/library-disks': disks({
        candidates: [
          { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_unknown' },
          { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.99e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null },
        ],
      }),
    },
  },
  {
    name: 'settings/disks-id-unknown-long',
    description: 'A disk the Mac has said nothing about for ten minutes on end (Core\'s disk_unknown_long): no Add and no button, and the row no longer says that CineHarbor checks again by itself: it says to unplug the disk and plug it in again, and to send a report if that does not help; a fresh SSD can be added',
    route: '/settings',
    focus: 'disks.title',
    overrides: {
      // LibraryDisks.list candidates: the Mac's list of its disks gave no id for the first disk at any read of the last
      // ten minutes, so Core's reason is disk_unknown_long (renameTo null), whatever its folders hold and whatever its name.
      '/api/library-disks': disks({
        candidates: [
          { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_unknown_long', renameTo: null },
          { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.99e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null, renameTo: null },
        ],
      }),
    },
  },
  // ---------- Seventh pass (FIXES-DISKS-7.md): a disk with the library disk's name is renamed first, never erased ----------
  ...(() => {
    // LibraryDisks.list: the old disk of a library move whose rename failed, still named like the library disk, a copy
    // on it; every library disk's id on file and its own none of them: disk_has_library_same_name, and the name Core gives.
    const twin = { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_has_library_same_name', renameTo: 'Library old' };
    const renamed = { ...twin, name: 'Library old', mount: '/Volumes/Library old', sameNameAs: null, reason: 'disk_has_library', renameTo: null };
    const tap = [{ click: 'disks.renameTwin', section: 'disks.title' }, { wait: 300 }];
    return [
      {
        name: 'settings/disks-twin-rename',
        description: 'A disk that holds a library\'s folders and bears the library disk\'s name: no advice to erase it (Disk Utility would show two disks of one name), the row asks to rename it first, with a button that names the new name',
        route: '/settings',
        focus: 'disks.title',
        overrides: { '/api/library-disks': disks({ candidates: [twin] }) },
      },
      {
        name: 'settings/disks-twin-renamed',
        description: '"Rename it" done: the disk is now named "Library old", and its row is the usual one (the advice to erase it, now safe to follow)',
        route: '/settings',
        focus: 'disks.title',
        overrides: () => {
          let done = false;
          return {
            '/api/library-disks': () => disks({ candidates: [done ? renamed : twin] }),
            'POST /api/library-disks/rename': () => ((done = true), { ok: true, to: 'Library old' }),
          };
        },
        steps: tap,
      },
      {
        name: 'settings/disks-twin-rename-unknown',
        description: '"Rename it" refused: the Mac did not say which disk this is at the tap (or it changed meanwhile), so nothing was renamed',
        route: '/settings',
        focus: 'disks.title',
        overrides: { '/api/library-disks': disks({ candidates: [twin] }), 'POST /api/library-disks/rename': reply(400, { error: 'rename_unknown' }) },
        steps: tap,
      },
      {
        name: 'settings/disks-twin-rename-refused',
        description: '"Rename it" refused by the Mac: said, with the Mac\'s own words under it',
        route: '/settings',
        focus: 'disks.title',
        overrides: { '/api/library-disks': disks({ candidates: [twin] }), 'POST /api/library-disks/rename': reply(400, { error: 'rename_failed: Failed to rename volume: Permission denied' }) },
        steps: tap,
      },
      // ---------- Eighth pass (FIXES-DISKS-8.md, N2): a disk that needs another name always gets one from the card ----------
      {
        name: 'settings/disks-twin-numbered',
        description: 'The names the library move gives an old disk are taken (a disk named "Library old" is connected): the row offers the same name with a number, shortened for exFAT',
        route: '/settings',
        focus: 'disks.title',
        // LibraryDisks.list / twinName: "Library old" is mounted, so the twin (exFAT, 11 letters at most) gets "Libra old 2".
        overrides: { '/api/library-disks': disks({ candidates: [{ ...twin, renameTo: 'Libra old 2' }, { ...renamed, freeBytes: 2.1e12, sizeBytes: 8e12 }] }) },
      },
      {
        name: 'settings/disks-twin-no-name',
        description: 'Every name CineHarbor could give the disk that bears the library disk\'s name is taken: no button, and the row says to leave both disks as they are, never to rename or erase one in Finder or Disk Utility',
        route: '/settings',
        focus: 'disks.title',
        // LibraryDisks.list: the reason stays, `renameTo` is null (twinName found none free).
        overrides: { '/api/library-disks': disks({ candidates: [{ ...twin, renameTo: null }] }) },
      },
      {
        name: 'settings/disks-twin-rename-taken',
        description: '"Rename it" refused because the name was taken between the list and the tap: said in words, and the row, read again, offers the next name',
        route: '/settings',
        focus: 'disks.title',
        overrides: () => {
          let tapped = false;
          return {
            '/api/library-disks': () => disks({ candidates: [tapped ? { ...twin, renameTo: 'Libra old 2' } : twin] }),
            // LibraryDisks.doRenameTwin: the name the row offered is taken now (`rename_no_name`, routes answer 400).
            'POST /api/library-disks/rename': () => ((tapped = true), reply(400, { error: 'rename_no_name' })),
          };
        },
        steps: tap,
      },
      {
        name: 'settings/engines-look-failed',
        description: 'The start\'s look at the other disks failed as a whole (the Mac\'s list of disks not read): no "This is the library disk now", and why',
        route: '/settings',
        focus: 'settings.engines',
        overrides: { '/api/stack/status': { ...otherDisk({ holdsLibrary: true }), diskLookFailed: true } },
      },
      {
        name: 'settings/engines-disk-unnoted-wait',
        description: 'No id on file, a copy on "Library Disk 1", the Mac silent about the disk at the place: the sentence names no button, says to wait, and what to do if "Library Disk 1" is the library disk',
        route: '/settings',
        focus: 'settings.engines',
        overrides: {
          '/api/stack/status': { ...otherDisk({ holdsLibrary: true, usedBytes: 9.1e12, uuid: null }), error: 'library_disk_unknown: Library Disk', diskUnnoted: true, diskUnnotedCopy: 'Library Disk 1' },
        },
      },
      {
        name: 'settings/engines-disk-unnoted-rename',
        description: 'No id on file, a copy on a disk under a name of its own ("Library Disk old"): the button, and if that one is the library disk, rename it in Finder after disconnecting the one in the place',
        route: '/settings',
        focus: 'settings.engines',
        overrides: {
          '/api/stack/status': { ...otherDisk({ holdsLibrary: true, usedBytes: 9.1e12 }), error: 'library_disk_unknown: Library Disk', diskUnnoted: true, diskUnnotedCopy: 'Library Disk old' },
        },
      },
      ...[
        ['back', 'the rename-back takes the library disk at "Library Disk 1" once the place is free', { diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true } }],
        ['replug', 'the rename-back would not take it: plug the library disk in again', { diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: 'Library Disk', renamesBack: false } }],
        ['connect', 'where the library disk is, is not known: connect it', {}],
      ].map(([then, what, status]) => ({
        name: `settings/disk-disconnect-place-${then}`,
        description: `"Disconnect safely" on the row of the disk that only holds the library disk's place: the question says what comes next, never "after you connect it again" (${what})`,
        route: '/settings',
        focus: 'disks.title',
        fullPage: false,
        overrides: { '/api/stack/status': { ...otherDisk(), ...status }, '/api/quiet-all': { phase: 'idle', owing: [], working: false } },
        steps: [{ click: 'disks.disconnect', section: 'disks.title' }, { wait: 300 }],
      })),
      {
        name: 'settings/disk-disconnect-place-done',
        description: 'The disk that only held the library disk\'s place is ejected: the toast says it can be unplugged, and what brings the library disk back',
        route: '/settings',
        focus: 'disks.title',
        overrides: {
          '/api/stack/status': { ...otherDisk(), diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true } },
          '/api/quiet-all': { phase: 'idle', owing: [], working: false },
          'POST /api/library-disks/disconnect': { ok: true },
        },
        steps: [{ click: 'disks.disconnect', section: 'disks.title' }, { wait: 300 }, { click: 'common.ok', in: '[role="alertdialog"]' }, { wait: 500 }],
      },
    ];
  })(),
  {
    name: 'settings/engines-other-disk',
    description: "Another disk came up under the library disk's name: the engines are stopped, nothing is written to it, and the one choice",
    route: '/settings',
    focus: 'settings.engines',
    overrides: { '/api/stack/status': otherDisk() },
  },
  {
    name: 'settings/engines-other-disk-question',
    description: 'The question before "This is the library disk now", with how much is on that disk',
    route: '/settings',
    fullPage: false,
    overrides: { '/api/stack/status': otherDisk() },
    steps: [{ click: 'setup.engines.diskChanged.adopt' }, { wait: 300 }],
  },
  {
    name: 'settings/engines-other-disk-no-id',
    description: "Another disk is at the library's place, the Mac did not say which, and the library's folders are not on it: no button",
    route: '/settings',
    focus: 'settings.engines',
    overrides: { '/api/stack/status': otherDisk({ uuid: null }) },
  },
  {
    name: 'settings/engines-other-disk-unknown-size',
    description: "Another disk is at the library's place and its sizes could not be read: no amount line (never 0 GB of 0 GB)",
    route: '/settings',
    focus: 'settings.engines',
    overrides: { '/api/stack/status': otherDisk({ sizeBytes: null, usedBytes: null, holdsLibrary: true }) },
  },
  {
    name: 'settings/engines-other-disk-unknown-size-question',
    description: 'The question before "This is the library disk now" when the sizes could not be read: it ends without the amounts',
    route: '/settings',
    fullPage: false,
    overrides: { '/api/stack/status': otherDisk({ sizeBytes: null, usedBytes: null, holdsLibrary: true }) },
    steps: [{ click: 'setup.engines.diskChanged.adopt' }, { wait: 300 }],
  },
  {
    name: 'settings/engines-other-disk-adopt-held',
    description: '"This is the library disk now" while another hold keeps the engines stopped: nothing was done, try again in a few minutes',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      '/api/stack/status': otherDisk(),
      // StackManager.adoptDisk refuses `held` while any hold keeps the engines stopped (routes/stack.ts answers 409).
      'POST /api/stack/adopt-disk': reply(409, { error: 'held' }),
    },
    steps: [{ click: 'setup.engines.diskChanged.adopt' }, { click: 'setup.engines.diskChanged.adopt', in: '[role="alertdialog"]' }, { waitFor: 'setup.engines.diskChanged.err.held' }],
  },
  {
    name: 'settings/engines-disk-unknown',
    description: 'The Mac did not say which disk is at the library\'s place while a copy of the library is mounted: the engines wait, checked every minute',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      '/api/stack/status': {
        ...otherDisk(),
        error: 'library_disk_unknown: Library Disk',
        diskChanged: null,
        diskUnknownSince: Date.now() - 2 * 60_000,
        diskUnknownCopy: true,
        log: ['"Library Disk" at the library\'s path: the Mac did not say which disk it is, and another disk holds a copy of the library — not taken on its folders; nothing is made on it and the engines stay stopped', 'Waiting for the library disk itself to be at its place — checking again every minute…'],
      },
    },
  },
  {
    name: 'settings/engines-disk-unknown-moved',
    description: 'The Mac did not say which disk is at the library\'s place, and the volume there is not the one of the last good look; no other disk is mounted: the engines stay stopped for now, checked every minute (the sentence names no copy)',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      // StackManager.checkLibraryDisks, verdict 'moved': library_disk_unknown with no copy mounted (diskUnknownCopy false).
      '/api/stack/status': {
        ...otherDisk(),
        error: 'library_disk_unknown: Library Disk',
        diskChanged: null,
        diskUnknownSince: Date.now() - 2 * 60_000,
        diskUnknownCopy: false,
        log: ['"Library Disk" at the library\'s path: the Mac did not say which disk it is, and it is not the volume the last good look saw there — not taken on its folders; nothing is made on it and the engines stay stopped', 'Waiting for the library disk itself to be at its place — checking again every minute…'],
      },
    },
  },
  {
    name: 'settings/engines-library-elsewhere',
    description: 'Another disk holds the library disk\'s place, and the library disk itself is connected under another name: the card says where, to disconnect the disk in its place from the Library disks card and then "Connected, start everything" (the rename-back takes the library disk), and offers no "This is the library disk now"',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      // StackManager.status() `diskElsewhere` (lookElsewhere): the id on file of the library disk read at "Library Disk 1";
      // `renamesBack`: the rename-back would take "Library Disk 1" once the place is free.
      '/api/stack/status': {
        ...otherDisk({ holdsLibrary: true }),
        diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true },
      },
    },
  },
  {
    name: 'settings/engines-library-elsewhere-replug',
    description: 'Another disk holds the library disk\'s place, the library disk is at "Library Disk 1", and the rename-back would not take it (another disk looks like it): disconnect the one in its place from the Library disks card, then plug the library disk in again',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      '/api/stack/status': {
        ...otherDisk({ holdsLibrary: true }),
        diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: 'Library Disk', renamesBack: false },
      },
    },
  },
  {
    name: 'settings/engines-library-elsewhere-rename',
    description: 'Another disk holds the library disk\'s place, and the library disk is connected under a name of its own ("Movies Backup"): disconnect the one in its place, then rename the library disk in Finder to its name',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      '/api/stack/status': {
        ...otherDisk({ holdsLibrary: true }),
        diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Movies Backup', other: 'Library Disk', renamesBack: false },
      },
    },
  },
  {
    name: 'settings/engines-library-maybe-elsewhere',
    description: 'Another disk is at the library\'s place, and a disk named "Library Disk 1" with a library\'s folders is connected whose id the Mac did not say: no "This is the library disk now", and the card says why',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      // StackManager.status() `diskMaybeElsewhere` (lookElsewhere): a "<name> N" lookalike, its id not said.
      '/api/stack/status': {
        ...otherDisk({ holdsLibrary: true }),
        diskMaybeElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1' },
      },
    },
  },
  {
    name: 'settings/engines-other-disk-adopt-maybe-elsewhere',
    description: '"This is the library disk now" from a page that did not know yet: Core refuses it while a disk that may be the library disk has no id from the Mac, and says which disk',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      '/api/stack/status': otherDisk({ holdsLibrary: true }),
      // StackManager.adoptDisk refuses `library_disk_maybe_elsewhere: <mount>` (routes/stack.ts answers 409).
      'POST /api/stack/adopt-disk': reply(409, { error: 'library_disk_maybe_elsewhere: Library Disk 1' }),
    },
    steps: [{ click: 'setup.engines.diskChanged.adopt' }, { click: 'setup.engines.diskChanged.adopt', in: '[role="alertdialog"]' }, { wait: 500 }],
  },
  {
    name: 'settings/engines-disk-unnoted',
    description: 'No id on file for the library disk, and a copy of a library is mounted on another disk: the start notes nothing and makes nothing; the card shows the disk at the library\'s place and lets the owner say it is the library disk',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      // StackManager.checkLibraryDisks, verdict 'unnoted': library_disk_unknown with `diskUnnoted` and `diskChanged`.
      '/api/stack/status': {
        ...otherDisk({ holdsLibrary: true, usedBytes: 9.1e12 }),
        error: 'library_disk_unknown: Library Disk',
        diskUnknownSince: Date.now() - 2 * 60_000,
        diskUnknownCopy: true,
        diskUnnoted: true,
        log: ['"Library Disk" at the library\'s path: no id is on file for the library disk, and another disk holds a copy of a library — which one is the library disk is not known, so nothing is noted or made and the engines stay stopped until the owner says it', 'Waiting for the library disk itself to be at its place — checking again every minute…'],
      },
    },
  },
  {
    name: 'settings/engines-disk-unnoted-question',
    description: 'The question before "This is the library disk now" when no disk was replaced: the start did not note which of two disks with a library\'s folders is the library disk',
    route: '/settings',
    fullPage: false,
    overrides: {
      '/api/stack/status': { ...otherDisk({ holdsLibrary: true, usedBytes: 9.1e12 }), error: 'library_disk_unknown: Library Disk', diskUnnoted: true },
    },
    steps: [{ click: 'setup.engines.diskChanged.adopt' }, { wait: 300 }],
  },
  {
    name: 'settings/engines-library-elsewhere-leftover',
    description: 'Only a folder left in the library disk\'s place, and the library disk connected under another name: CineHarbor tries every minute to give it its name back; if not, eject it in Finder, plug it in again, and restart the Mac if it comes back under that name',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      // library_disk_missing with `diskElsewhere`: nothing mounted at the path, the rename-back (restoreDiskNames) takes "Library Disk 1".
      '/api/stack/status': {
        ...otherDisk(),
        error: 'library_disk_missing: Library Disk',
        diskChanged: null,
        diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: null, renamesBack: true },
        log: ['It did not come back to its place — eject "Library Disk 1" safely, unplug it and plug it in again; if it comes back as "Library Disk 1" again, restart the Mac', 'Waiting for the library disk to be connected — checking again every minute…'],
      },
    },
  },
  {
    name: 'settings/engines-library-elsewhere-leftover-replug',
    description: 'Only a folder left in the library disk\'s place, and the rename-back would not take the library disk (another disk looks like it): eject it in Finder, plug it in again, restart the Mac if it comes back under that name',
    route: '/settings',
    focus: 'settings.engines',
    overrides: {
      '/api/stack/status': {
        ...otherDisk(),
        error: 'library_disk_missing: Library Disk',
        diskChanged: null,
        diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: null, renamesBack: false },
      },
    },
  },
  {
    name: 'settings/disk-reconnect-other-name',
    description: '"Connected, start everything" while the library disk is back under another name and its name could not be given back: what to do next, never a rename to the name it has',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({ disks: [mainDisk({ mounted: false }), second()], disconnected: { slug: 'main', name: 'Library Disk', at: now - 600e3, stage: 'stopped' } }),
      '/api/stack/status': held('disk_disconnected:main'),
      // LibraryDisks.doReconnect: `disk_other_name: <name>` (routes/disks.ts answers 409).
      'POST /api/library-disks/reconnect': reply(409, { error: 'disk_other_name: Library Disk 1' }),
    }),
    steps: [{ click: 'disks.reconnect' }, { wait: 500 }],
  },
  {
    name: 'settings/stop-everything-start-other-name',
    description: '"Start everything again" while the library disk is back under another name and its name could not be given back: what to do next, never a rename to the name it has',
    route: '/settings',
    focus: 'quiet.title',
    overrides: {
      '/api/quiet-all': { phase: 'stopped', owing: [], working: false, ejected: ['/Volumes/Library Disk'], notEjected: [], connected: [] },
      '/api/stack/status': held('stop_everything'),
      '/api/vpn/status': { enabled: true, connected: false },
      // QuietAll.resume: `disk_other_name: <names>` (routes answer 409).
      'POST /api/quiet-all/resume': reply(409, { error: 'disk_other_name: Library Disk 1' }),
    },
    steps: [{ click: 'quiet.resume' }, { wait: 500 }],
  },
  {
    name: 'settings/move-done',
    description: 'The library move is done: the old disk keeps a full copy, to be kept as a backup and erased before it is ever added',
    route: '/settings',
    focus: 'move.title',
    overrides: ({ now }) => ({ '/api/library-move': copy(now, { phase: 'done', copiedBytes: 9.1e12, rateBps: 0, sourceName: 'Library Disk' }) }),
  },
  {
    name: 'settings/disk-disconnecting',
    description: 'The second disk is being disconnected (engines stopping, not safe to unplug yet)',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({ disconnected: { slug: 'fast-ssd', name: 'Fast SSD', at: now - 30e3, stage: 'stopping' } }),
      '/api/stack/status': held('disk_disconnected:fast-ssd', 'ready'),
    }),
  },
  {
    name: 'settings/disk-disconnected-place',
    description: 'After "Disconnect safely" on the disk that only held the library disk\'s place: the lasting line says everything is stopped until "Connected, start everything" is pressed, never "until it is connected again"',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      // LibraryDisks.carryOut: the record of the disconnect (the main row's name), the engines held for it.
      '/api/library-disks': disks({ disks: [mainDisk({ mounted: false })], disconnected: { slug: 'main', name: 'Library Disk', at: now - 60e3, stage: 'stopped' } }),
      '/api/stack/status': held('disk_disconnected:main'),
    }),
  },
  {
    name: 'settings/stop-everything-start-wrong-disk',
    description: '"Start everything again" while the disk under the library disk\'s name is another disk: refused, and the words send to the row of the "Library disks" card, never to a rename in Finder',
    route: '/settings',
    focus: 'quiet.title',
    overrides: {
      '/api/quiet-all': { phase: 'stopped', owing: [], working: false, ejected: ['/Volumes/Library Disk'], notEjected: [], connected: [] },
      '/api/stack/status': held('stop_everything'),
      '/api/vpn/status': { enabled: true, connected: false },
      // QuietAll.resume: `wrong_disk` (routes answer 409).
      'POST /api/quiet-all/resume': reply(409, { error: 'wrong_disk' }),
    },
    steps: [{ click: 'quiet.resume' }, { wait: 500 }],
  },
  {
    name: 'settings/disk-disconnected',
    description: 'The second disk was disconnected safely and may be unplugged',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({ disks: [mainDisk(), second({ mounted: false })], disconnected: { slug: 'fast-ssd', name: 'Fast SSD', at: now - 600e3, stage: 'stopped' } }),
      '/api/stack/status': held('disk_disconnected:fast-ssd'),
    }),
  },
  {
    name: 'settings/move-copying',
    description: 'The library is being copied to a new disk; downloads and uploads are held down meanwhile (core/src/system/movecap.ts copyLimits)',
    route: '/settings',
    focus: 'move.title',
    overrides: ({ now }) => ({ '/api/library-move': copy(now, { limits: { down: 4 * 1048576, up: 500 * 1024 } }) }),
  },
  {
    name: 'settings/move-copied',
    description: 'The library copy is done: "Switch now" waits for the owner',
    route: '/settings',
    focus: 'move.title',
    overrides: ({ now }) => ({ '/api/library-move': copy(now, { phase: 'copied', copiedBytes: 9.1e12, rateBps: 0 }) }),
  },
  {
    name: 'settings/stop-everything-list-not-known',
    description: 'Stop everything while the download program does not answer the card (GET /api/quiet-all with `listNotKnown`): "Unknown right now" above a Stop everything button that can still be pressed',
    route: '/settings',
    focus: 'quiet.title',
    overrides: { '/api/quiet-all': { phase: 'idle', owing: [], working: false, reminder: true, listNotKnown: true } },
  },
  {
    name: 'settings/stop-everything-stopped',
    description: 'Everything is stopped and the library disk ejected: safe to unplug',
    route: '/settings',
    focus: 'quiet.title',
    overrides: {
      '/api/quiet-all': { phase: 'stopped', owing: [], working: false, ejected: ['/Volumes/Library Disk'], notEjected: [], connected: [] },
      '/api/stack/status': held('stop_everything'),
      '/api/vpn/status': { enabled: true, connected: false },
    },
  },
  {
    name: 'settings/cleanup-three-disks',
    description: 'The Disk space card when the library sits on three disks: the figure is the main disk\'s, and the two other disks follow by name on a quiet line',
    route: '/settings',
    focus: 'cleanup.title',
    // GET /api/cleanup/space (core/src/system/space.ts librarySpace): the main disk, and each other library disk connected now.
    overrides: { '/api/cleanup/space': { free: 10.87e12, others: [{ name: 'Library 2', free: 22.3e12 }, { name: 'Spare SSD', free: 3.7e12 }] } },
  },
  {
    name: 'settings/cleanup-not-removed',
    description: 'Cleanup: three titles chosen, two were not removed, each with why',
    route: '/settings',
    focus: 'cleanup.title',
    overrides: ({ now }) => ({
      // Before the removal all three are suggested; after it, the two that stayed.
      '/api/cleanup/suggestions': (req) => (req.count === 0 ? suggestions(now) : suggestions(now).slice(1)),
      'POST /api/cleanup/apply': {
        results: [
          { kind: 'movie', id: MOVIES[1].id, ok: true },
          { kind: 'movie', id: MOVIES[3].id, ok: false, error: 'disk_not_connected' },
          { kind: 'tv', id: SHOWS[2].id, ok: false, error: 'EBUSY: resource busy or locked' },
        ],
      },
    }),
    steps: [
      { click: 'cleanup.show', section: 'cleanup.title' },
      { tick: true, section: 'cleanup.title' },
      { click: 'cleanup.apply', section: 'cleanup.title' },
      { click: 'common.ok', in: '[role="alertdialog"]' },
      { waitFor: 'cleanup.notRemoved' },
    ],
  },
  {
    name: 'settings/update-held',
    description: 'A new version is waiting; installing was refused while the library switches disks',
    route: '/settings',
    focus: 'updates.title',
    overrides: ({ now }) => ({
      '/api/update/status': updateStatus(now, {
        latest: '0.9.228', available: true, error: 'library_switch_running',
        changes: { he: ['העתקת הספרייה ממשיכה גם אחרי עדכון'], en: ['The library copy carries on after an update'] },
      }),
      '/api/library-move': copy(now, { phase: 'switching', step: 'final', copiedBytes: 9.1e12, rateBps: 0 }),
    }),
  },
  {
    name: 'settings/updates-early-off',
    description: 'The Updates card of a Mac that takes only versions sent to everyone (the "before everyone else" box off)',
    route: '/settings',
    focus: 'updates.title',
    overrides: {},
  },
  {
    name: 'settings/updates-own-installer',
    description: "The Updates card of the owner's build, which has its own place on the update server: its install command for a new Mac, with a Copy button (GET /api/update/own-installer; a made-up root)",
    route: '/settings',
    focus: 'updates.title',
    overrides: { '/api/update/own-installer': { command: `curl -fsSL https://updates.example.test/p-${'0'.repeat(32)}/install.sh | bash` } },
  },
  {
    name: 'settings/updates-early-on',
    description: 'The Updates card of a Mac that gets new versions before everyone else (the box ticked)',
    route: '/settings',
    focus: 'updates.title',
    overrides: ({ now }) => ({ '/api/update/status': updateStatus(now, { channel: 'beta' }) }),
  },
  {
    name: 'settings/updates-early-unticked',
    description: 'Right after the "before everyone else" box was unticked: the installed test version stays until a newer one is out',
    route: '/settings',
    focus: 'updates.title',
    overrides: ({ now }) => {
      // Core checks the stable side before it answers (PUT /api/update/settings): it offers an older version,
      // so nothing is available and the installed one stays.
      let channel = 'beta';
      const status = () => updateStatus(now, channel === 'beta' ? { channel } : { channel, latest: '0.9.200', lastCheck: new Date(now).toISOString() });
      return {
        '/api/update/status': () => status(),
        'PUT /api/update/settings': () => ((channel = 'stable'), status()),
      };
    },
    steps: [{ click: 'updates.early', section: 'updates.title' }, { waitFor: 'updates.earlyOff' }],
  },
  {
    name: 'settings/update-waits-viewing',
    description: 'Someone is watching: the Updates card offers the new version, and says it installs by itself after the viewing',
    route: '/settings',
    focus: 'updates.title',
    overrides: ({ now }) => ({
      '/api/viewing': watching(now),
      '/api/update/status': updateStatus(now, {
        latest: '0.9.231', available: true, waitingFor: 'viewing',
        changes: { he: ['עדכון לא מותקן לבד באמצע צפייה'], en: ['An update is not installed by itself in the middle of a viewing'] },
      }),
    }),
  },
  {
    name: 'settings/update-restart-waits-viewing',
    description: 'The new version is in place, and its restart waits for the viewing: the Updates card says so, with "Restart now"',
    route: '/settings',
    focus: 'updates.title',
    overrides: ({ now }) => ({
      '/api/viewing': watching(now),
      '/api/update/status': updateStatus(now, {
        latest: '0.9.231', available: true, state: 'restarting', waitingFor: 'viewing',
        changes: { he: ['עדכון לא מותקן לבד באמצע צפייה'], en: ['An update is not installed by itself in the middle of a viewing'] },
      }),
    }),
  },
  // --- Viewing mode: the card in Settings, and the jobs that wait for the end of a viewing.
  {
    name: 'settings/viewing-off',
    description: 'Viewing mode switched off in Settings',
    route: '/settings',
    focus: 'viewing.title',
    overrides: { '/api/viewing': viewing({ enabled: false, state: 'off' }) },
  },
  {
    name: 'settings/viewing-off-still-slow',
    description: 'Switched off during a viewing 25 minutes ago, and the speeds could not be put back yet: "Off", and still slowed in amber',
    route: '/settings',
    focus: 'viewing.title',
    overrides: ({ now }) => ({ '/api/viewing': viewing({ enabled: false, state: 'off', restoring: true, seenAt: new Date(now - 25 * 60e3).toISOString(), upInForce: 512000, downInForce: 2097152 }) }),
  },
  {
    name: 'settings/viewing-watching',
    description: 'Someone is watching: slowed, three jobs wait (a move to the Trash says how many titles), and a move that waited before did not start',
    route: '/settings',
    focus: 'viewing.title',
    overrides: ({ now }) => ({
      '/api/viewing': watching(now, {
        waiting: [...twoWaiting(now), cleanupWaiting(now, now - 6 * 60e3)],
        done: [
          { id: '1731200000000', job: 'move', at: new Date(now - 3 * 3600e3).toISOString(), outcome: 'failed', error: 'not_enough_space' },
          { id: '1731190000000', job: 'cleanup', at: new Date(now - 20 * 3600e3).toISOString(), outcome: 'started', summary: { ok: 2, failed: 1 }, errors: ['disk_not_connected'] },
        ],
      }),
    }),
  },
  {
    name: 'settings/viewing-cleanup-left',
    description: 'A move to the Trash that waited ran after the viewing and left two of three titles in place: amber, with each reason',
    route: '/settings',
    focus: 'viewing.title',
    overrides: ({ now }) => ({
      '/api/viewing': viewing({
        seenAt: new Date(now - 50 * 60e3).toISOString(),
        done: [{ id: '1731265400000', job: 'cleanup', at: new Date(now - 45 * 60e3).toISOString(), outcome: 'started', summary: { ok: 1, failed: 2 }, errors: ['disk_not_connected', 'EBUSY: resource busy or locked'] }],
      }),
    }),
  },
  {
    name: 'settings/viewing-during-copy',
    description: 'Someone is watching while the library is copied: seeding chosen 1 MB/s, held at the copy\'s 500 KB/s',
    route: '/settings',
    focus: 'viewing.title',
    overrides: ({ now }) => ({ '/api/viewing': watching(now, { up: 1048576, upInForce: 512000 }), '/api/library-move': copy(now) }),
  },
  {
    name: 'settings/viewing-save-failed',
    description: 'Switching viewing mode off got no answer from home: the switch shows what Core last said, and one line',
    route: '/settings',
    focus: 'viewing.title',
    overrides: { 'POST /api/viewing': drop() },
    steps: [{ click: 'viewing.enabled', section: 'viewing.title' }, { waitFor: 'viewing.saveNoAnswer' }],
  },
  {
    name: 'settings/viewing-after-move',
    description: 'Nobody watches any more; a move to the Trash still waits because titles are moving between disks: only "Don\'t start it" is offered',
    route: '/settings',
    focus: 'viewing.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({ moves: [movingNow(now)] }),
      '/api/viewing': viewing({ seenAt: new Date(now - 6 * 60e3).toISOString(), waitingFor: 'move', waiting: [{ ...cleanupWaiting(now, now - 25 * 60e3), waitsFor: 'move' }] }),
    }),
  },
  {
    name: 'settings/disks-move-waiting',
    description: 'Moving everything from the second disk was tapped during a viewing: both kinds wait, each with its two buttons',
    route: '/settings',
    focus: 'disks.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks(),
      '/api/viewing': watching(now, {
        waiting: [
          { id: '1731265392000', job: 'move', at: new Date(now - 5 * 60e3).toISOString(), kind: 'movie', n: 38, to: 'main', ids: range(2001, 38) },
          { id: '1731265392001', job: 'move', at: new Date(now - 5 * 60e3).toISOString(), kind: 'tv', n: 4, to: 'main', ids: range(3001, 4) },
        ],
      }),
    }),
  },
  {
    name: 'settings/cleanup-waiting-reload',
    description: 'The page opened again while a move to the Trash of two titles waits: those two are marked as waiting and cannot be chosen again',
    route: '/settings',
    focus: 'cleanup.title',
    overrides: ({ now }) => ({
      '/api/cleanup/suggestions': suggestions(now),
      '/api/viewing': watching(now, { waiting: [{ ...cleanupWaiting(now, now - 8 * 60e3), n: 2, items: suggestions(now).slice(1).map((s) => ({ kind: s.kind, id: s.id })) }] }),
    }),
    steps: [{ click: 'cleanup.show', section: 'cleanup.title' }, { waitFor: 'cleanup.waitsViewing' }],
  },
  {
    name: 'settings/cleanup-waiting-move',
    description: 'A move to the Trash of two titles still waits after the viewing because titles are moving between disks: they are marked so, and only "Don\'t start it" is offered',
    route: '/settings',
    focus: 'cleanup.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({ moves: [movingNow(now)] }),
      '/api/cleanup/suggestions': suggestions(now),
      '/api/viewing': viewing({
        seenAt: new Date(now - 6 * 60e3).toISOString(),
        waitingFor: 'move',
        waiting: [{ ...cleanupWaiting(now, now - 25 * 60e3), n: 2, items: suggestions(now).slice(1).map((s) => ({ kind: s.kind, id: s.id })), waitsFor: 'move' }],
      }),
    }),
    // The line over the list says the same words: wait a little more for the list's own marks.
    steps: [{ click: 'cleanup.show', section: 'cleanup.title' }, { waitFor: 'viewing.waitAfter.move' }, { wait: 600 }],
  },
  // After the viewing, titles move between disks: the cleanup waits for that move (its own line says so,
  // `waitsFor`), while the Organize next to it starts within minutes (the list's `waitingFor` is null).
  ...[
    ['settings/viewing-after-move-beside', 'viewing.title', 'The Settings card\'s list'],
    ['settings/cleanup-waiting-move-beside', 'cleanup.title', 'The Disk space card'],
  ].map(([name, focus, where]) => ({
    name,
    description: `${where}: a move to the Trash waits for the move between disks (only "Don't start it"), next to an Organize that starts in the next few minutes (both buttons)`,
    route: '/settings',
    focus,
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks({ moves: [movingNow(now)] }),
      // The Disk space card's suggestions are asked only after its "show" tap.
      ...(focus === 'cleanup.title' ? { '/api/cleanup/suggestions': suggestions(now) } : {}),
      '/api/viewing': viewing({
        seenAt: new Date(now - 6 * 60e3).toISOString(),
        waitingFor: null,
        waiting: [
          { ...cleanupWaiting(now, now - 25 * 60e3), n: 2, items: suggestions(now).slice(1).map((s) => ({ kind: s.kind, id: s.id })), waitsFor: 'move' },
          { id: '1731265331000', job: 'organize', at: new Date(now - 20 * 60e3).toISOString() },
        ],
      }),
    }),
    ...(focus === 'cleanup.title' ? { steps: [{ click: 'cleanup.show', section: 'cleanup.title' }, { waitFor: 'viewing.waitAfter.move' }, { wait: 600 }] } : {}),
  })),
  {
    name: 'settings/viewing-after-move-behind-cleanup',
    description: 'Nobody watches any more; a move to the Trash that waited is moving its titles, and a move between disks waits for it: only "Don\'t start it" is offered',
    route: '/settings',
    focus: 'viewing.title',
    overrides: ({ now }) => ({
      '/api/library-disks': twoDisks(),
      // The cleanup left the list and is still working ("starting", not shown); the move behind it says so on its
      // own line, and the list's reason stays null (Core never names a cleanup for the list).
      '/api/viewing': viewing({
        seenAt: new Date(now - 6 * 60e3).toISOString(),
        waitingFor: null,
        waiting: [{ id: '1731265392000', job: 'move', at: new Date(now - 20 * 60e3).toISOString(), kind: 'movie', n: 1, to: 'fast-ssd', ids: [7], waitsFor: 'cleanup' }],
        done: [{ id: '1731265400000', job: 'cleanup', at: new Date(now - 60e3).toISOString(), outcome: 'starting' }],
      }),
    }),
  },
  {
    name: 'settings/cleanup-waiting',
    description: 'Moving to the Trash tapped during a viewing: nothing moved, it happens by itself after the viewing',
    route: '/settings',
    focus: 'cleanup.title',
    overrides: ({ now }) => {
      // Core writes the entry down when the tap arrives: the list has it only after that.
      let tapped = false;
      return {
        '/api/cleanup/suggestions': suggestions(now),
        'POST /api/cleanup/apply': () => ((tapped = true), { ok: true, waiting: { id: '1731265400000' } }),
        '/api/viewing': () => watching(now, tapped ? { waiting: [cleanupWaiting(now)] } : {}),
      };
    },
    steps: [
      { click: 'cleanup.show', section: 'cleanup.title' },
      { tick: true, section: 'cleanup.title' },
      { click: 'cleanup.apply', section: 'cleanup.title' },
      { click: 'common.ok', in: '[role="alertdialog"]' },
      { waitFor: 'cleanup.viewingWaiting' },
    ],
  },
  // After "Restart" in the question: the button says it is restarting while Core's start runs (`applying`, stack
  // manager status), then "✓ The engines are up". The start here takes two seconds from the tap.
  ...[
    ['restarting', 600, 'the button says it is restarting, and a second tap does nothing'],
    ['restarted', 4500, 'the start has ended: the button says the engines are up'],
  ].map(([name, wait, description]) => ({
    name: `settings/restart-engines-${name}`,
    description: `Restart & reconfigure engines, after the question: ${description}`,
    route: '/settings',
    focus: 'settings.engines',
    overrides: ({ now }) => {
      let tapped = 0;
      const status = {
        phase: 'ready', message: '', error: null, log: [], dockerInstalled: true, dockerRunning: true, holds: [],
        containers: ['gluetun', 'qbittorrent', 'sonarr', 'radarr', 'prowlarr', 'bazarr'].map((service) => ({ service, state: 'running', health: service === 'gluetun' ? 'healthy' : '' })),
      };
      return {
        // As Core answers (routes/stack.ts): ok, and no hold.
        'POST /api/stack/apply': () => ((tapped = Date.now()), { ok: true, held: [] }),
        '/api/stack/status': () => ({ ...status, applying: !!tapped && Date.now() - tapped < 2000 }),
      };
    },
    steps: [{ click: 'settings.restart' }, { click: 'settings.restartYes', in: '[role="alertdialog"]' }, { wait }],
  })),
];
