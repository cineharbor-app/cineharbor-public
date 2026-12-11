// How many requests the sound's pass sends to each engine and to Plex (plex/sound.ts), counted by fakes that record
// every request: a first whole pass, a daily pass with nothing new and a pass for new files, on a library of 150
// shows, 12,000 episodes and 300 candidates. Also: Plex's index is built at most once in a pass, and a candidate
// Plex does not find is searched again at most once a day, whatever kind of pass. Made-up titles; the clock (also
// Date.now, which Plex's index reads) is the test's own.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { PlexClient, type PlexMediaItem } from '../src/plex/plex.ts';
import { FILES, PASS, SoundPass, type PassRecord } from '../src/plex/sound.ts';

const clock = { at: Date.parse('2026-11-13T08:00:00Z') };
mock.method(Date, 'now', () => clock.at);

const H = 3_600_000;
const FILMS = 100; // all candidates; the last five are not in Plex
const SHOWS = 150; // 80 episode files each; shows 1-10 hold 20 candidates each
const stream = (id: number, lang: string, selected = false) => ({ id, streamType: 2, languageCode: lang, ...(selected ? { selected } : {}) });
const item = (part: number, type: string, french: boolean): PlexMediaItem => ({ type, Media: [{ Part: [{ id: part, Stream: [stream(part * 10 + 1, french ? 'fre' : 'eng', true), stream(part * 10 + 2, french ? 'eng' : 'fre')] }] }] });

function library() {
  const calls = new Map<string, number>();
  const limits: (number | undefined)[] = [];
  const count = (k: string) => calls.set(k, (calls.get(k) ?? 0) + 1);
  const films = Array.from({ length: FILMS }, (_, i) => i + 1);
  const plex = Object.assign(Object.create(PlexClient.prototype) as PlexClient, {
    sections: async () => (count('plex sections'), [{ key: '1', type: 'movie', title: 'Films', locations: [] }, { key: '2', type: 'show', title: 'Shows', locations: [] }]),
    items: async (key: string, _type: number, limitMs?: number) => {
      count(`plex items ${key}`);
      limits.push(limitMs);
      return key === '1'
        ? films.filter((n) => n <= FILMS - 5).map((n) => ({ ratingKey: `f${n}`, title: `Made-Up Film ${n}`, Guid: [{ id: `tmdb://${5000 + n}` }] }))
        : Array.from({ length: SHOWS }, (_, i) => ({ ratingKey: `s${i + 1}`, title: `Made-Up Show ${i + 1}`, Guid: [{ id: `tvdb://${9000 + i + 1}` }] }));
    },
    machineId: async () => (count('plex machineId'), 'srv'),
    search: async () => (count('plex search'), []),
    episodes: async (show: string) => (count('plex episodes'), Array.from({ length: 80 }, (_, e) => ({ ratingKey: `${show}e${e + 1}`, parentIndex: 1, index: e + 1 }))),
    raw: async (path: string) => (count(`plex ${path}`), { MediaContainer: { size: 0 } }),
    readItem: async (key: string) => {
      count('plex read');
      const n = Number(/\d+$/.exec(key)![0]);
      return key.startsWith('f') ? item(n, 'movie', n % 2 === 1) : item(Number(key.slice(1).replace('e', '0')), 'episode', n % 2 === 1);
    },
    setPartStreams: async () => void count('plex write'),
  });
  const candidateEp = (show: number, ep: number) => show <= 10 && ep <= 20;
  const get = (engine: string) => async (path: string) => {
    count(`${engine} ${path.replace(/\d+/g, 'N')}`);
    if (path === '/movie') return films.map((n) => ({ title: `Made-Up Film ${n}`, year: 2020, tmdbId: 5000 + n, movieFile: { id: n, mediaInfo: { audioLanguages: 'fre/eng' } } }));
    if (path === '/series') return Array.from({ length: SHOWS }, (_, i) => ({ id: i + 1, title: `Made-Up Show ${i + 1}`, tvdbId: 9000 + i + 1, path: `/data/TV/Made-Up Show ${i + 1}`, statistics: { episodeFileCount: 80 } }));
    const show = Number(/seriesId=(\d+)/.exec(path)![1]);
    const eps = Array.from({ length: 80 }, (_, e) => e + 1);
    if (path.startsWith('/episodefile')) return eps.map((e) => ({ id: show * 1000 + e, mediaInfo: { audioLanguages: candidateEp(show, e) ? 'eng/fre' : 'eng' } }));
    return eps.map((e) => ({ episodeFileId: show * 1000 + e, seasonNumber: 1, episodeNumber: e }));
  };
  const m = new Map<string, unknown>();
  const state = { get: <T,>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
  const timers: { fn: () => void; ms: number }[] = [];
  const pass = new SoundPass({
    state: state as never,
    enabled: () => true,
    plex: () => plex,
    engines: () => ({ radarr: { get: get('radarr') }, sonarr: { get: get('sonarr') } }) as never,
    ready: async () => true,
    watching: () => false,
    libraryRoot: () => '/lib',
    hostPath: (p) => p.replace(/^\/data/, '/lib'),
    log: () => {},
  });
  pass.now = () => clock.at;
  pass.sleep = async (ms) => void (clock.at += ms);
  pass.timeout = (fn, ms) => void timers.push({ fn, ms });
  pass.interval = () => {};
  const take = () => {
    const out = Object.fromEntries([...calls.entries()].sort());
    calls.clear();
    return out;
  };
  return { pass, state, take, timers, limits };
}

test('requests: a first whole pass, a daily pass with nothing new and a new-files pass', async () => {
  const lib = library();
  await lib.pass.ask({ whole: true });
  const first = lib.state.get<PassRecord>(PASS)!.last!;
  assert.deepEqual([first.ended, first.candidates, first.changed, first.left, first.notFound], ['done', 300, 148, 147, 5]);
  assert.ok(first.endedAt - first.startedAt < 20 * 60_000);
  assert.deepEqual(lib.take(), {
    'plex /status/sessions': 295,
    'plex episodes': 10,
    'plex items 1': 1,
    'plex items 2': 1,
    'plex machineId': 1,
    'plex read': 295,
    'plex search': 5,
    'plex sections': 1,
    'plex write': 148,
    'radarr /movie': 1,
    'sonarr /episode?seriesId=N': 10,
    'sonarr /episodefile?seriesId=N': 150,
    'sonarr /series': 1,
  });
  // A new episode arrives three hours later in show 1 (its file is a candidate the engine lists now).
  clock.at += 3 * H;
  lib.state.set(FILES, Object.fromEntries(Object.entries(lib.state.get<Record<string, number>>(FILES)!).filter(([k]) => k !== 'e1001')));
  await lib.pass.ask({ folders: new Set(['/lib/TV/Made-Up Show 1/Season 01']) });
  assert.deepEqual(lib.take(), {
    'plex /status/sessions': 1,
    'plex episodes': 1,
    'plex items 1': 1,
    'plex items 2': 1,
    'plex machineId': 1,
    'plex read': 1,
    'plex sections': 1,
    'radarr /movie': 1,
    'sonarr /episode?seriesId=N': 1,
    'sonarr /episodefile?seriesId=N': 1,
    'sonarr /series': 1,
  });
  // The next day, nothing new: the five films not found are searched once more (a day after), nothing else.
  clock.at += 22 * H;
  await lib.pass.ask({ whole: true });
  assert.deepEqual(lib.take(), {
    'plex items 1': 1,
    'plex items 2': 1,
    'plex machineId': 1,
    'plex search': 5,
    'plex sections': 1,
    'radarr /movie': 1,
    'sonarr /episodefile?seriesId=N': 150,
    'sonarr /series': 1,
  });
  // A new-files pass the same day searches none of them again.
  clock.at += H;
  await lib.pass.ask({ folders: new Set(['/lib/TV/Made-Up Show 2/Season 01']) });
  assert.equal(lib.take()['plex search'], undefined);
});

test("Plex's index is built at most once in a pass, however many candidates it does not find", async () => {
  const lib = library();
  // Every request takes over a minute of the clock: the link's look-up would build the index again at each miss.
  const plex = lib.pass['d'].plex()!;
  const search = plex.search.bind(plex);
  plex.search = async (q: string) => ((clock.at += 61_000), search(q));
  clock.at += 2 * H;
  await lib.pass.ask({ whole: true });
  const calls = lib.take();
  assert.equal(calls['plex sections'], 1);
  assert.equal(calls['plex search'], 5);
});

test("a pass reads each library's list of items with a 30 s limit, not the link's 300 s", async () => {
  const lib = library();
  clock.at += 2 * H;
  await lib.pass.ask({ whole: true });
  assert.deepEqual(lib.limits, [30_000, 30_000]);
});
