// Plex files not on the disk (plex/missingparts.ts): the media parts Plex lists whose file is not on a connected
// library disk now — per library, the items with no other copy on the disk, and up to 30 examples with their show and
// episode or film and year (the report is private; the titles here are made up). A disk not connected is "disk away",
// never missing; a disk that may be asleep is left alone by the look of the timer. Looked at every 4 hours in the
// background and on every report, one look at a time; State now says what the last look found. Plex and the Mac's disks
// are fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PlexMissingParts, PlexGoneWatch, missingPartsSection, missingPartsLine, MISSING_PARTS_KEY, EVERY_MS, type MissingParts, type MissingRecord } from '../src/plex/missingparts.ts';

type Item = { ratingKey: string; title: string; year?: number; grandparentTitle?: string; parentIndex?: number; index?: number; Media: { Part: { file: string }[] }[] };
const film = (key: string, title: string, year: number, ...files: string[]): Item => ({ ratingKey: key, title, year, Media: files.map((file) => ({ Part: [{ file }] })) });
const episode = (key: string, show: string, s: number, e: number, ...files: string[]): Item => ({
  ratingKey: key,
  title: `Episode ${e}`,
  grandparentTitle: show,
  parentIndex: s,
  index: e,
  Media: files.map((file) => ({ Part: [{ file }] })),
});

const MAIN = '/Users/someone/Main Library';
const TWO = '/Volumes/Made Up Two/CineHarbor';
const AWAY = '/Volumes/Made Up Away/CineHarbor';
const roots = { main: MAIN, extra: [{ slug: 'two', root: TWO }, { slug: 'away', root: AWAY }] };
const CHANGED = Date.parse('2026-12-01T10:00:00Z');

/** `onDisk`: the files on the disk; their folders are there too, and so is every root. */
function make(o: { films?: Item[]; episodes?: Item[]; onDisk?: string[]; folders?: string[]; unreadable?: Set<string>; slow?: Set<string>; mounted?: (p: string) => boolean }) {
  const plex = {
    sections: async () => [
      { key: '1', type: 'movie', title: 'Owner Films', locations: [`${MAIN}/Movies`] },
      { key: '2', type: 'show', title: 'Owner Shows', locations: [`${MAIN}/TV`] },
      { key: '9', type: 'artist', title: 'Music', locations: ['/Users/someone/Music'] },
    ],
    libraryFiles: async (key: string) => (key === '1' ? (o.films ?? []) : key === '2' ? (o.episodes ?? []) : []),
  };
  const files = new Set(o.onDisk ?? []);
  const dirs = new Set([...(o.folders ?? []), ...[...files].map((f) => path.dirname(f)), MAIN, TWO, AWAY]);
  const looked: string[] = [];
  const m = new PlexMissingParts(plex as never, () => roots);
  m.mounted = o.mounted ?? ((p) => !p.startsWith('/Volumes/Made Up Away'));
  m.list = async (dir) => {
    looked.push(dir);
    if (o.slow?.has(dir)) await new Promise(() => {});
    if (o.unreadable?.has(dir)) return 'error';
    if (!dirs.has(dir)) return 'gone';
    return [...files].filter((f) => path.dirname(f) === dir).map((f) => path.basename(f));
  };
  // As the Mac's disks answer: case and Unicode form do not matter.
  const same = (a: string) => a.normalize('NFC').toLowerCase();
  m.exists = async (p) => {
    looked.push(p);
    return [...files].some((f) => same(f) === same(p));
  };
  m.changedAt = async () => CHANGED;
  return { m, looked };
}

const look = async (m: PlexMissingParts, skip?: (disk: string) => boolean) => {
  const r = await m.read(skip);
  assert.ok(typeof r !== 'string', String(r));
  return r;
};

test('a file Plex lists that is not on a connected disk is counted per library and shown with its show and episode or film and year, and whether the item has another copy on the disk', async () => {
  const { m, looked } = make({
    films: [
      film('101', 'Made-Up Film', 2001, `${MAIN}/Movies/Made-Up Film (2001)/Made-Up Film.mkv`),
      film('102', 'Other Made-Up Film', 2002, `${MAIN}/Movies/Other Made-Up Film (2002)/Old Copy.mkv`, `${MAIN}/Movies/Other Made-Up Film (2002)/New Copy.mkv`),
      film('103', 'Third Made-Up Film', 2003, `${TWO}/Movies/Third Made-Up Film (2003)/Third.mkv`),
      film('104', 'Film On A Disk Away', 2004, `${AWAY}/Movies/Film D (2004)/Film D.mkv`),
      film('105', 'Film Elsewhere', 2005, '/Users/someone/Elsewhere/Film E.mkv'),
    ],
    episodes: [
      episode('201', 'Made-Up Show', 1, 1, `${TWO}/TV/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`),
      episode('202', 'Made-Up Show', 1, 2, `${TWO}/TV/Made-Up Show/Season 01/Made-Up Show S01E02.mkv`),
      episode('203', 'Made-Up Show', 2, 10, `${TWO}/TV/Made-Up Show/Season 02/Made-Up Show S02E10.mkv`),
    ],
    onDisk: [
      `${MAIN}/Movies/Made-Up Film (2001)/Made-Up Film.mkv`,
      `${MAIN}/Movies/Other Made-Up Film (2002)/New Copy.mkv`,
      `${TWO}/TV/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`,
    ],
    folders: [`${TWO}/Movies/Third Made-Up Film (2003)`],
  });
  const r = await look(m);
  assert.equal(r.missing, 4);
  assert.equal(r.items, 4);
  assert.equal(r.noCopy, 3, 'the film with a new copy beside the old one has another copy');
  assert.deepEqual(r.missingByDisk, { main: 1, two: 3 });
  assert.ok(!looked.some((p) => p.startsWith(AWAY)), 'a disk not connected is never looked into');
  assert.ok(!looked.some((p) => p.startsWith('/Users/someone/Elsewhere')), 'a file on no library disk is not looked at');
  const names = r.examples.map((e) => `${e.name} | ${e.folder} | ${e.disk} | ${e.otherCopy} | ${e.folderGone ? 'gone' : e.folderChangedAt}`);
  assert.deepEqual(names, [
    `Third Made-Up Film (2003) | Third Made-Up Film (2003) | two | no | ${CHANGED}`,
    `Made-Up Show S01E02 | Made-Up Show/Season 01 | two | no | ${CHANGED}`,
    'Made-Up Show S02E10 | Made-Up Show/Season 02 | two | no | gone',
    `Other Made-Up Film (2002) | Other Made-Up Film (2002) | main | yes | ${CHANGED}`,
  ]);
  const s = missingPartsSection(r, roots);
  assert.match(s, /Library 1 "Owner Films" \(films\): 6 part\(s\) in Plex; 2 not on the disk; not looked at: 1 disk away, 0 disk may be asleep, 1 outside the library disks/);
  assert.match(s, /Library 2 "Owner Shows" \(shows\): 3 part\(s\) in Plex; 2 not on the disk;/);
  assert.match(s, /Items with a file not on the disk: 4; with no other copy on the disk: 3/);
  assert.match(s, /Third Made-Up Film \(2003\) — folder "Third Made-Up Film \(2003\)" on disk 2; another copy: no; the folder last changed 2026-12-01 10:00Z/);
  assert.match(s, /Made-Up Show S02E10 — folder "Made-Up Show\/Season 02" on disk 2; another copy: no; the folder is not there/);
  assert.match(s, /Other Made-Up Film \(2002\) — folder "Other Made-Up Film \(2002\)" on Main; another copy: yes \(harmless\)/);
});

test('an item whose other copy is on a disk that is away is not called "no other copy"', async () => {
  const { m } = make({ films: [film('301', 'Made-Up Twin', 2010, `${TWO}/Movies/Twin/Twin.mkv`, `${AWAY}/Movies/Twin/Twin.mkv`)], folders: [`${TWO}/Movies/Twin`] });
  const r = await look(m);
  assert.equal(r.missing, 1);
  assert.equal(r.noCopy, 0);
  assert.equal(r.examples[0].otherCopy, 'not known');
});

test('a disk that drops off during the look turns its files from "not on the disk" into "disk away"', async () => {
  let gone = false;
  const { m } = make({ films: [film('401', 'Made-Up Drop', 2011, `${TWO}/Movies/Drop/Drop.mkv`)], mounted: (p) => !(gone && p.startsWith(TWO)) && !p.startsWith(AWAY) });
  const list = m.list;
  m.list = async (dir) => {
    const r = await list(dir);
    if (dir === `${TWO}/Movies/Drop`) gone = true; // the disk left while its folder was read: an empty folder now
    return r;
  };
  const r = await look(m);
  assert.equal(r.missing, 0);
  assert.equal(r.libraries[0].away, 1);
  assert.equal(r.noCopy, 0);
});

test('a folder that could not be read, or a file whose look did not answer, is never "not on the disk"', async () => {
  const { m } = make({ films: [film('501', 'Made-Up Locked', 2012, `${TWO}/Movies/Locked/Locked.mkv`)], unreadable: new Set([`${TWO}/Movies/Locked`]) });
  const r = await look(m);
  assert.equal(r.missing, 0);
  assert.equal(r.looked, 0);
  assert.equal(r.examples.length, 0);
});

test('a file name the disk spells in another Unicode form, or another case, is on the disk', async () => {
  const nfd = 'Café Made-Up'; // what Plex may hold
  const nfc = 'Café Made-Up'; // what the folder lists
  const { m } = make({ films: [film('601', nfd, 2013, `${TWO}/Movies/X/${nfd}.mkv`), film('602', 'Made-Up Case', 2014, `${TWO}/Movies/X/Made-Up Case.mkv`)], onDisk: [`${TWO}/Movies/X/${nfc}.mkv`, `${TWO}/Movies/X/made-up case.mkv`] });
  const r = await look(m);
  assert.equal(r.missing, 0);
});

test("the timer's look leaves a disk that may be asleep alone and says so; the report's look reads it", async () => {
  const o = { films: [film('701', 'Made-Up Sleeper', 2015, `${TWO}/Movies/S/S.mkv`)] };
  const a = make(o);
  const r = await look(a.m, (disk) => disk === 'two');
  assert.ok(!a.looked.some((p) => p.startsWith(TWO)), 'nothing on a disk that may be asleep is read');
  assert.equal(r.libraries[0].asleep, 1);
  assert.equal(r.missing, 0);
  const b = make(o);
  assert.equal((await look(b.m)).missing, 1);
});

test('the look stops at its part cap and at its time limit, says how far it got, and a folder that did not answer is not missing', async () => {
  const films = Array.from({ length: 40 }, (_, i) => film(String(800 + i), `Made-Up ${i}`, 2000, `${MAIN}/Movies/F${i}/F${i}.mkv`));
  const capped = make({ films });
  capped.m.maxParts = 35;
  const r = await look(capped.m);
  assert.equal(r.total, 40);
  assert.equal(r.looked, 35);
  assert.equal(r.examples.length, 30, 'thirty examples at most');
  assert.match(missingPartsSection(r, roots), /Looked at 35 of 40 part\(s\) \(at most 35/);

  const slow = make({ films: films.slice(0, 3), slow: new Set([`${MAIN}/Movies/F1`]) });
  slow.m.diskLimitMs = 50;
  slow.m.parallel = 1;
  const t = await look(slow.m);
  assert.equal(t.looked, 1);
  assert.equal(t.missing, 1);
  assert.equal(t.noCopy, 1);
  assert.match(missingPartsSection(t, roots), /Looked at 1 of 3 part\(s\) \(the look stops after/);
});

test('a Plex that does not answer is said by the kind of failure, and a library that fails stops nothing else', async () => {
  const m = new PlexMissingParts({ sections: async () => Promise.reject(Object.assign(new Error('x /Users/someone'), { name: 'TimeoutError' })), libraryFiles: async () => [] } as never, () => roots);
  assert.equal(await m.read(), 'Plex did not answer (timeout)');
  const { m: n } = make({});
  (n as unknown as { plex: unknown }).plex = {
    sections: async () => [
      { key: '1', type: 'movie', title: 'a', locations: [] },
      { key: '2', type: 'show', title: 'b', locations: [] },
    ],
    libraryFiles: async (k: string) => (k === '1' ? Promise.reject(new Error('no')) : [episode('7', 'Made-Up Show', 1, 1, `${MAIN}/TV/x.mkv`)]),
  };
  const r = await look(n);
  const s = missingPartsSection(r, roots);
  assert.match(s, /Library 1 "a" \(films\): Plex did not answer \(no answer\)/);
  assert.match(s, /Library 2 "b" \(shows\): 1 part\(s\) in Plex; 1 not on the disk/);
});

// ---- State now ----

const result = (o: Partial<MissingParts>): MissingParts => ({
  at: Date.parse('2026-12-03T08:00:00Z'),
  why: 'timer',
  ms: 1000,
  libraries: [],
  examples: [],
  missing: 0,
  items: 0,
  noCopy: 0,
  missingByDisk: {},
  noCopyByDisk: {},
  looked: 0,
  total: 0,
  stopped: null,
  maxParts: 20_000,
  diskLimitMs: 120_000,
  ...o,
});

test('State now says "Plex files not on the disk: N (M with no other copy)", marked only when an item has no copy on a connected disk', () => {
  const now = Date.parse('2026-12-03T09:00:00Z');
  const harmless = missingPartsLine({ last: result({ missing: 2, items: 2, noCopy: 0, missingByDisk: { two: 2 } }) }, roots, now)!;
  assert.equal(harmless.machine, 'Plex files not on the disk');
  assert.equal(harmless.state, '2 (0 with no other copy)');
  assert.deepEqual(harmless.broken, []);
  assert.match(harmless.detail, /disk 2 2; looked at 2026-12-03 08:00 UTC by the 4-hourly look/);
  const bad = missingPartsLine({ last: result({ missing: 3, items: 3, noCopy: 2, missingByDisk: { main: 1, two: 2 }, noCopyByDisk: { two: 2 } }) }, roots, now)!;
  assert.equal(bad.state, '3 (2 with no other copy)');
  assert.equal(bad.broken.length, 1);
  assert.match(bad.broken[0], /2 item\(s\) in Plex have no file on a connected disk \(disk 2 2\)/);
  // A look older than a day is said, never marked: the disk may have moved on.
  const old = missingPartsLine({ last: result({ missing: 3, items: 3, noCopy: 2, missingByDisk: { two: 3 }, noCopyByDisk: { two: 2 } }) }, roots, now + 2 * 86_400_000)!;
  assert.deepEqual(old.broken, []);
  assert.match(old.detail, /older than a day/);
});

test('State now says nothing of Plex files when the last look found none, no look ended, or the record is of the older kind', () => {
  assert.equal(missingPartsLine({ last: result({}) }, roots, Date.now()), null);
  assert.equal(missingPartsLine(null, roots, Date.now()), null);
  assert.equal(missingPartsLine({ at: 1, missingByDisk: { two: 3 } } as never, roots, Date.now()), null);
  // A look that failed is said.
  const f = missingPartsLine({ failed: { at: Date.parse('2026-12-03T08:00:00Z'), why: 'Plex did not answer (timeout)' } }, roots, Date.parse('2026-12-03T09:00:00Z'))!;
  assert.match(f.state, /not known/);
  assert.match(f.detail, /Plex did not answer \(timeout\)/);
});

test('State now reads the stored look back, by the disks\' labels', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const mem = new Map<string, unknown>([[MISSING_PARTS_KEY, { last: result({ missing: 3, items: 3, noCopy: 1, missingByDisk: { two: 3 }, noCopyByDisk: { two: 1 } }) }]]);
  const get = <T,>(k: string) => (mem.get(k) as T) ?? null;
  const placement = { libraryDisks: [{ slug: 'two', root: TWO }] };
  const lines = stateNow({ now: Date.parse('2026-12-03T09:00:00Z'), get, holds: [], engines: { phase: 'ready' }, placement } as never);
  const line = lines.find((l) => l.machine === 'Plex files not on the disk')!;
  assert.equal(line.state, '3 (1 with no other copy)');
  assert.match(line.detail!, /^disk 2 3;/);
  assert.equal(line.broken?.length, 1);
});

// ---- The watch: when it looks ----

function watch(o: { look?: () => PlexMissingParts | null; nobody?: () => boolean; busy?: () => string | null; mem?: Map<string, unknown> } = {}) {
  const mem = o.mem ?? new Map<string, unknown>();
  let now = Date.parse('2026-12-03T08:00:00Z');
  let reads = 0;
  const waiting: (() => void)[] = [];
  let hold = false;
  const one = () => {
    const { m } = make({ films: [film('901', 'Made-Up Gone', 2016, `${MAIN}/Movies/G/G.mkv`)] });
    const plex = (m as unknown as { plex: { libraryFiles: (k: string) => Promise<unknown> } }).plex;
    const files = plex.libraryFiles;
    plex.libraryFiles = async (k: string) => {
      reads++;
      if (hold) await new Promise<void>((r) => waiting.push(r));
      return files(k);
    };
    return m;
  };
  const w = new PlexGoneWatch({
    look: o.look ?? one,
    state: { get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k, v) => void mem.set(k, v) },
    roots: () => roots,
    nobody: o.nobody ?? (() => true),
    busy: o.busy ?? (() => null),
    mayBeAsleep: () => false,
    now: () => now,
    log: () => {},
  });
  return {
    w,
    mem,
    reads: () => reads,
    hold: (h: boolean) => (hold = h),
    release: () => waiting.splice(0).forEach((r) => r()),
    advance: (ms: number) => (now += ms),
  };
}

test('one look at a time: a report during the timer\'s look joins it, and its result is stored for State now', async () => {
  const t = watch();
  t.hold(true);
  const a = t.w.run('timer');
  const b = t.w.run('report');
  await new Promise((r) => setTimeout(r, 10));
  t.release();
  t.hold(false);
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra, rb);
  assert.equal(t.reads(), 2, 'films and shows read once');
  const rec = t.mem.get(MISSING_PARTS_KEY) as MissingRecord;
  assert.equal(rec.last!.missing, 1);
  assert.equal(rec.last!.why, 'timer');
});

test('the timer looks at most every 4 hours counted from the last try (stored: a restart does not make it look again), and not while somebody watches or the disks are busy', async () => {
  const mem = new Map<string, unknown>();
  let nobody = false;
  let busy: string | null = null;
  const t = watch({ mem, nobody: () => nobody, busy: () => busy });
  assert.equal(await t.w.tick(), 'somebody watches');
  nobody = true;
  busy = 'library copy';
  assert.equal(await t.w.tick(), 'library copy');
  busy = null;
  assert.equal(await t.w.tick(), 'looked');
  t.advance(EVERY_MS - 60_000);
  assert.equal(await t.w.tick(), 'not due');
  // Core restarts: a new watch reads the stored try.
  const again = watch({ mem });
  again.advance(EVERY_MS - 60_000);
  assert.equal(await again.w.tick(), 'not due');
  again.advance(2 * 60_000);
  assert.equal(await again.w.tick(), 'looked');
  // A try that a restart cut off still counts as a try: saved before the look began.
  const cut = new Map<string, unknown>();
  const c = watch({ mem: cut });
  c.hold(true);
  void c.w.run('timer');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(typeof (cut.get(MISSING_PARTS_KEY) as MissingRecord).triedAt === 'number');
  c.release();
  c.hold(false);
  // No Plex: nothing to look at.
  const none = watch({ look: () => null });
  assert.equal(await none.w.tick(), 'no Plex');
});

test("the report shows the look it started when it ends in time, else the last one stored, and the look still ends and is stored", async () => {
  const t = watch();
  const s = await t.w.forReport(5_000);
  assert.match(s, /Made-Up Gone \(2016\)/);
  assert.match(s, /on the report/);
  t.hold(true);
  t.advance(20 * 60_000); // past the 15 minutes Plex's lists are kept
  const late = await t.w.forReport(20);
  assert.match(late, /still running/);
  assert.match(late, /The last look:/);
  assert.match(late, /Made-Up Gone \(2016\)/);
  t.release();
  t.hold(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((t.mem.get(MISSING_PARTS_KEY) as MissingRecord).last!.at, Date.parse('2026-12-03T08:20:00Z'));
});
