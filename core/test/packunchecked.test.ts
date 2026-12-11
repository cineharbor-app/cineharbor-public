// The owner's 1990 show (reports of Nov 28 to Dec 3): a whole-series DVD pack finished downloading, its folder import was
// asked of the shows engine, the engine imported nothing, and 30 seconds later the pack was kept as "the import cannot be
// checked" because some of its videos name no episode. Nobody was told which episodes were left out, nor why, and 46
// episodes that were in the pack stayed missing for days. Show names, titles and files here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packImportReport, startSeriesPacks, PACK_WHY_KEY, type SeriesPackJob } from '../src/engines/seriespacks.ts';
import { verdictOf, type PackFacts } from '../src/engines/verdict.ts';
import { cardLine } from '../../web/src/homecard.ts';

const SHOW = 'Harbor Lane Made Up';
const TITLE = 'Harbor Lane Made Up (1990-1992 Complete Series) DVDRIP';
const FOLDER = '/data/.downloads/packs/Harbor Lane Made Up (1990-1992 Complete Series)';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function store() {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

/** The pack downloaded whole and its import asked (command 9); the engine's answers as given. */
function stack(o: { eps: () => { seasonNumber: number; episodeNumber: number; hasFile: boolean }[]; command?: unknown; look?: () => unknown; asks?: string[]; deleted?: string[] }) {
  return {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'h1', name: TITLE, category: 'cineharbor-packs', added_on: 1, progress: 1, state: 'stalledUP', content_path: FOLDER }],
        files: async () => [],
        setFilePriority: async () => {},
        deleteTorrents: async (h: string[]) => void o.deleted?.push(h.join()),
        trackers: async () => [{ url: 'udp://open.example/announce' }],
      },
      sonarr: {
        get: async (p: string) => {
          o.asks?.push(p);
          if (p.startsWith('/episode?')) return o.eps();
          if (p === '/command/9') return o.command ?? { status: 'completed', result: 'successful', message: 'Completed' };
          if (p.startsWith('/manualimport?')) {
            if (!o.look) throw new Error('timeout');
            return o.look();
          }
          throw new Error(`unexpected ${p}`);
        },
        post: async () => ({ id: 9 }),
      },
    }),
  };
}

/** Selected from a pack whose files name S01E01, S01E02 and S02E01, and two videos that name no episode. */
const importing = (o: Partial<SeriesPackJob> = {}): SeriesPackJob => ({ seriesId: 7, show: SHOW, title: TITLE, mode: { kind: 'missing' }, at: Date.now() - 86_400_000, hash: 'h1', selected: true, wantedEps: ['1:1', '1:2', '2:1'], unparsed: 2, commandId: 9, scanAt: Date.now() - 60_000, ...o });

test('an import that cannot be checked still counts what can be told: which of the episodes its files name the library has, and which it lacks', async () => {
  const s = store();
  const logs: string[] = [];
  s.set('packs.series', [importing()]);
  // Only S01E01 got a file (it had one before); the engine says "completed" all the same.
  const eps = () => [
    { seasonNumber: 1, episodeNumber: 1, hasFile: true },
    { seasonNumber: 1, episodeNumber: 2, hasFile: false },
    { seasonNumber: 2, episodeNumber: 1, hasFile: false },
  ];
  const stop = startSeriesPacks(stack({ eps }) as never, s as never, (m) => void logs.push(m), 20);
  await wait(90);
  stop();
  const j = s.get<SeriesPackJob[]>('packs.series')![0];
  assert.equal(j.kept, true);
  assert.deepEqual(j.told?.lack, ['1:2', '2:1']);
  assert.equal(j.told?.have, 1);
  const line = logs.find((m) => /cannot be checked/.test(m)) ?? '';
  assert.match(line, /2 of the 3 episodes its other files name are not in the library \(S01E02, S02E01\)/, logs.join('\n'));
  // Kept, never deleted on it.
  assert.equal(s.get<SeriesPackJob[]>('packs.series')!.length, 1);
});

test("the engine's own answer to the folder import is kept and said: its command's status, result and message", async () => {
  const s = store();
  const logs: string[] = [];
  s.set('packs.series', [importing()]);
  const eps = () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: false }, { seasonNumber: 1, episodeNumber: 2, hasFile: false }, { seasonNumber: 2, episodeNumber: 1, hasFile: false }];
  const stop = startSeriesPacks(stack({ eps, command: { status: 'completed', result: 'unsuccessful', message: 'Failed to import' } }) as never, s as never, (m) => void logs.push(m), 20);
  await wait(90);
  stop();
  const j = s.get<SeriesPackJob[]>('packs.series')![0];
  assert.deepEqual(j.importSaid, { status: 'completed', result: 'unsuccessful', message: 'Failed to import' });
  assert.ok(logs.some((m) => /the shows engine said: completed, unsuccessful, "Failed to import"/.test(m)), logs.join('\n'));
});

test("a pack that imported nothing says why: the engine's reasons for each of its files, counted, asked by folder and never by the show", async () => {
  const s = store();
  const asks: string[] = [];
  const logs: string[] = [];
  s.set('packs.series', [importing()]);
  const eps = () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: false }, { seasonNumber: 1, episodeNumber: 2, hasFile: false }, { seasonNumber: 2, episodeNumber: 1, hasFile: false }];
  const look = () => [
    { path: `${FOLDER}/Season 1/${SHOW} - S01E01 - Copper Rings.avi`, size: 1, rejections: [{ reason: 'Not an upgrade for existing episode file(s)', type: 'permanent' }] },
    { path: `${FOLDER}/Season 1/${SHOW} - S01E02 - Salt Harbor.avi`, size: 1, rejections: [{ reason: 'Unknown Series', type: 'permanent' }] },
    { path: `${FOLDER}/Season 2/${SHOW} - S02E01 - Glass Pier.avi`, size: 1, rejections: [{ reason: 'Unknown Series', type: 'permanent' }] },
    { path: `${FOLDER}/Extras/Behind the scenes.avi`, size: 1, rejections: [] },
  ];
  const stop = startSeriesPacks(stack({ eps, look, asks }) as never, s as never, (m) => void logs.push(m), 20);
  await wait(120);
  stop();
  const ask = asks.find((p) => p.startsWith('/manualimport?'));
  assert.equal(ask, `/manualimport?folder=${encodeURIComponent(FOLDER)}&filterExistingFiles=false`);
  const why = s.get<Record<string, { listed: number; ok: number; reasons: { reason: string; files: number; examples: string[] }[] }>>(PACK_WHY_KEY)!.h1;
  assert.equal(why.listed, 4);
  assert.equal(why.ok, 1);
  assert.deepEqual(why.reasons.map((r) => [r.reason, r.files]), [['Unknown Series', 2], ['Not an upgrade for existing episode file(s)', 1]]);
  assert.ok(why.reasons[0].examples.includes(`${SHOW} - S01E02 - Salt Harbor.avi`));
  assert.ok(logs.some((m) => /the shows engine's reasons for the pack's files: Unknown Series \(2\)/.test(m)), logs.join('\n'));
  // The report: the job, what can be told, the engine's own answer, its reasons.
  const r = packImportReport(s.get);
  assert.match(r, /Harbor Lane Made Up/);
  assert.match(r, /kept, not checked/);
  assert.match(r, /not in the library: S01E01, S01E02, S02E01/);
  assert.match(r, /the shows engine said: completed, successful, "Completed"/);
  assert.match(r, /Unknown Series: 2 file\(s\)/);
});

test("the engine not answering the look is not a reason: said so, and asked again later (never more than three times)", async () => {
  const s = store();
  s.set('packs.series', [importing()]);
  const eps = () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: false }, { seasonNumber: 1, episodeNumber: 2, hasFile: false }, { seasonNumber: 2, episodeNumber: 1, hasFile: false }];
  const stop = startSeriesPacks(stack({ eps }) as never, s as never, () => {}, 20);
  await wait(90);
  stop();
  const why = s.get<Record<string, { tries: number; failed?: string; reasons?: unknown[] }>>(PACK_WHY_KEY)!.h1;
  assert.equal(why.tries, 1);
  assert.match(why.failed ?? '', /timeout/);
  assert.equal(why.reasons, undefined);
  assert.match(packImportReport(s.get), /the shows engine's look at the pack's folder did not answer \(timeout\)/);
});

test('a kept pack looked at again counts anew: an episode brought since is no longer said to be missing', async () => {
  const s = store();
  s.set('packs.series', [importing({ kept: true, checkedAt: 0, commandId: undefined, told: { at: 1, have: 0, lack: ['1:1', '1:2', '2:1'] } })]);
  s.set(PACK_WHY_KEY, { h1: { at: 1, tries: 1, listed: 0, ok: 0, reasons: [] } });
  const eps = () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: true }, { seasonNumber: 1, episodeNumber: 2, hasFile: true }, { seasonNumber: 2, episodeNumber: 1, hasFile: false }];
  const deleted: string[] = [];
  const stop = startSeriesPacks(stack({ eps, deleted }) as never, s as never, () => {}, 20);
  await wait(90);
  stop();
  const j = s.get<SeriesPackJob[]>('packs.series')![0];
  assert.deepEqual(j.told?.lack, ['2:1']);
  assert.equal(j.told?.have, 2);
  assert.deepEqual(deleted, []);
});

// Dec 6, the owner's season 4 pack: the folder import "completed, successful" two seconds after the one before it ended,
// and imported none of five files the engine's own look found nothing against. How long the engine worked on it tells an
// import that never looked at the files from one that refused them.
test("the engine's answer to the folder import keeps how long it waited and how long it ran, and the report says it", async () => {
  const s = store();
  const logs: string[] = [];
  s.set('packs.series', [importing({ wantedEps: ['4:1', '4:2'], unparsed: 0 })]);
  const eps = () => [{ seasonNumber: 4, episodeNumber: 1, hasFile: false }, { seasonNumber: 4, episodeNumber: 2, hasFile: false }];
  const command = { status: 'completed', result: 'successful', message: 'Completed', queued: '2026-12-06T08:04:43.000Z', started: '2026-12-06T08:06:41.500Z', ended: '2026-12-06T08:06:43.000Z' };
  const stop = startSeriesPacks(stack({ eps, command }) as never, s as never, (m) => void logs.push(m), 20);
  await wait(90);
  stop();
  const j = s.get<SeriesPackJob[]>('packs.series')![0];
  assert.equal(j.importSaid?.waited, 118_500);
  assert.equal(j.importSaid?.ran, 1_500);
  assert.ok(logs.some((m) => /the shows engine said: completed, successful, "Completed" \(it waited 119 s in its queue and ran 2 s\)/.test(m)), logs.join('\n'));
  assert.match(packImportReport(s.get), /the shows engine said: completed, successful, "Completed" \(it waited 119 s in its queue and ran 2 s\)/);
});

test("a file the engine's look calls a sample is named with its size beside the sizes of the pack's other files", async () => {
  const s = store();
  const logs: string[] = [];
  s.set('packs.series', [importing({ wantedEps: ['2:1', '2:2', '2:3', '2:4'], unparsed: 0 })]);
  const eps = () => [1, 2, 3, 4].map((n) => ({ seasonNumber: 2, episodeNumber: n, hasFile: n > 1 }));
  const GB = 1024 ** 3;
  const look = () => [
    { path: `${FOLDER}/Show.S02E01.mkv`, size: 1.02 * GB, rejections: [{ reason: 'Sample', type: 'permanent' }] },
    { path: `${FOLDER}/Show.S02E02.mkv`, size: 0.98 * GB, rejections: [] },
    { path: `${FOLDER}/Show.S02E03.mkv`, size: 1.05 * GB, rejections: [] },
    { path: `${FOLDER}/Show.S02E04.mkv`, size: 1.1 * GB, rejections: [] },
  ];
  const stop = startSeriesPacks(stack({ eps, look }) as never, s as never, (m) => void logs.push(m), 20);
  await wait(120);
  stop();
  const r = packImportReport(s.get);
  assert.match(r, /4 file\(s\), 3 with no reason against them \(0\.98-1\.10 GB\)/, r);
  assert.match(r, /Sample: 1 file\(s\) \(e\.g\. Show\.S02E01\.mkv 1\.02 GB\)/, r);
  assert.ok(logs.some((m) => /Sample \(1: Show\.S02E01\.mkv 1\.02 GB; the others 0\.98-1\.10 GB\)/.test(m)), logs.join('\n'));
});

// ---------- Home: what the card says ----------

const row = { hash: 'h1', name: TITLE, state: 'stalledUP', progress: 1, num_complete: 0, size: 1, total_size: 1, ratio: 0, seeding_time: 0, tracker: 'udp://open/announce', category: 'cineharbor-packs' };
const facts = (j: Partial<SeriesPackJob>, o: Partial<PackFacts> = {}): PackFacts => ({ source: 'pack', job: importing({ kept: true, ...j }), listRead: true, torrent: row, trackers: false, memory: null, ...o });

test("State now counts the kept packs with episodes still out, and marks one an hour on that nothing brings from the download", async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const s = store();
  const kept = importing({ kept: true, told: { at: Date.now() - 2 * 3_600_000, have: 1, lack: ['1:2', '2:1'] } });
  s.set('packs.series', [kept]);
  const line = () => stateNow({ now: Date.now(), get: s.get, holds: [], engines: { phase: 'ready' } } as never).find((l) => l.machine === 'Whole-show packs')!;
  assert.match(line().detail ?? '', /1 kept with episodes still out of the library \(2 episodes\)/);
  assert.equal(line().broken?.length, 1);
  assert.match(line().broken![0], /nothing brings them from the download/);
  // Its bring on its way (or ended): nothing to mark.
  s.set('bring.searches', [{ seriesId: 7, season: null, at: 1, phase: 'waiting', phaseAt: 1, brought: [], pack: 'h1' }]);
  assert.deepEqual(line().broken, []);
  // Counted just now: the bring starts within minutes, nothing to mark yet.
  s.set('bring.searches', []);
  s.set('packs.series', [{ ...kept, told: { ...kept.told!, at: Date.now() } }]);
  assert.deepEqual(line().broken, []);
});
