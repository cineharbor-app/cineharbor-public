// The report's section of what Plex holds that is not on the disk (plex/missing.ts): per library CineHarbor uses,
// how many files Plex holds, how many are not on the disk now and why, how many items have more than one version,
// and the three items with the most missing files — counts only, no title and no path. Plex and the Mac's disks are
// fakes (made-up names); nothing in Plex is changed and a disk that is not connected is not looked into.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlexMissing } from '../src/plex/missing.ts';
import { HttpError } from '../src/engines/http.ts';

type Item = { ratingKey: string; title: string; grandparentRatingKey?: string; grandparentTitle?: string; Media: { Part: { file: string }[] }[] };
const film = (key: string, ...files: string[]): Item => ({ ratingKey: key, title: `Made-Up Film ${key}`, Media: files.map((file) => ({ Part: [{ file }] })) });
const episode = (key: string, show: string, file: string): Item => ({ ratingKey: key, title: `Episode ${key}`, grandparentRatingKey: show, grandparentTitle: `Made-Up Show ${show}`, Media: [{ Part: [{ file }] }] });

const M = '/Volumes/Made Up Disk/CineHarbor/Movies';
const T = '/Volumes/Made Up Disk/CineHarbor/TV';
const AWAY = '/Volumes/Made Up Away/CineHarbor/Movies';

function make(o: { films?: Item[]; episodes?: Item[]; filmsFail?: boolean | unknown; onDisk?: string[]; mounted?: (p: string) => boolean; slowMs?: number }) {
  const asked: string[] = [];
  const plex = {
    sections: async () => [
      { key: '1', type: 'movie', title: 'Owner Films', locations: ['/Volumes/Made Up Disk/CineHarbor/Movies', AWAY] },
      { key: '2', type: 'show', title: 'Owner Shows', locations: [T] },
      { key: '3', type: 'movie', title: 'Home videos', locations: ['/Users/someone/Movies'] },
    ],
    libraryFiles: async (key: string, type: number, limitMs: number) => {
      asked.push(`${key}:${type}:${limitMs}`);
      if (key === '1' && o.filmsFail) throw o.filmsFail === true ? Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) : o.filmsFail;
      return key === '1' ? (o.films ?? []) : key === '2' ? (o.episodes ?? []) : [];
    },
  };
  const disk = new Set(o.onDisk ?? []);
  const looked: string[] = [];
  const m = new PlexMissing(plex as never, [{ movie: M, show: T }, { movie: AWAY, show: '/Volumes/Made Up Away/CineHarbor/TV' }]);
  m.mounted = o.mounted ?? ((p) => !p.startsWith('/Volumes/Made Up Away'));
  m.exists = async (p) => {
    looked.push(p);
    if (o.slowMs) await new Promise((r) => setTimeout(r, o.slowMs));
    return disk.has(p) || [...disk].some((f) => f.startsWith(`${p}/`));
  };
  m.list = async (dir) => {
    looked.push(`list ${dir}`);
    return [...disk].filter((f) => f.slice(0, f.lastIndexOf('/')) === dir).map((f) => f.slice(f.lastIndexOf('/') + 1));
  };
  return { m, asked, looked };
}

test('each way a file is missing is counted: the disk not connected, the folder not there, the file not in its folder (replaced or not)', async () => {
  const { m, asked, looked } = make({
    films: [
      film('1', `${M}/Made-Up Film One (2020)/Made-Up Film One (2020).mkv`),
      film('2', `${AWAY}/Made-Up Film Two (2021)/Made-Up Film Two (2021).mkv`),
      film('3', `${M}/Made-Up Film Three (2019)/Made-Up Film Three (2019).mkv`),
      film('4', `${M}/Made-Up Film Four (2018)/Made-Up Film Four (2018) 720p.mkv`, `${M}/Made-Up Film Four (2018)/Made-Up Film Four (2018) 2160p.mkv`),
      film('5', `${M}/Made-Up Film Five (2017)/Made-Up Film Five (2017).mkv`),
    ],
    episodes: [episode('11', 's1', `${T}/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`), episode('12', 's1', `${T}/Made-Up Show/Season 01/Made-Up Show S01E02.mkv`)],
    onDisk: [
      `${M}/Made-Up Film One (2020)/Made-Up Film One (2020).mkv`,
      `${M}/Made-Up Film Four (2018)/Made-Up Film Four (2018) 720p.mkv`,
      // Film four's 2160p file was replaced by another one in the same folder.
      `${M}/Made-Up Film Four (2018)/Made-Up Film Four (2018) 1080p.mkv`,
      // Film five's folder holds only subtitles now.
      `${M}/Made-Up Film Five (2017)/Made-Up Film Five (2017).he.srt`,
      `${T}/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`,
    ],
  });
  // The section's clock stands still: the list of libraries took no time on it, whatever the machine's load.
  m.now = () => 1_000_000;
  const text = await m.section();
  // Only the libraries CineHarbor uses are read, each with what is left of the read's 25 s (all of it here);
  // nothing else is asked of Plex.
  assert.deepEqual(asked.map((a) => a.split(':').slice(0, 2).join(':')).sort(), ['1:1', '2:4']);
  assert.deepEqual(asked.map((a) => Number(a.split(':')[2])), [25_000, 25_000]);
  assert.match(text, /Library 1 \(films\): 6 file\(s\) in Plex; 4 not on the disk now: 1 the disk is not connected, 1 the folder is not there, 2 the folder is there and the file is not \(1 of them with another video file in the folder\); 1 item\(s\) with more than one version/);
  assert.match(text, /Library 2 \(shows\): 2 file\(s\) in Plex; 1 not on the disk now: 0 the disk is not connected, 0 the folder is not there, 1 the folder is there and the file is not \(0 of them with another video file in the folder\); 0 item\(s\) with more than one version/);
  assert.match(text, /Looked at 8 of 8 file\(s\) on the disk/);
  // Most missing first, then the larger item: a film's two versions, the show's two episodes, then a one-file film.
  assert.match(text, /The items with the most missing files: a film, 1 of 2 file\(s\); a show, 1 of 2 file\(s\); a film, 1 of 1 file\(s\)$/m);
  // A disk that is not connected is not looked into.
  assert.ok(!looked.some((p) => p.includes('Made Up Away')), looked.join('\n'));
});

test('the section names no title and no path', async () => {
  const { m } = make({
    films: [film('1', `${M}/Made-Up Film One (2020)/Made-Up Film One (2020).mkv`)],
    episodes: [episode('11', 's1', `${T}/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`)],
  });
  const text = await m.section();
  assert.doesNotMatch(text, /Made|Volumes|Owner|Season|\.mkv|\//);
  assert.match(text, /a show, 1 of 1 file\(s\)/);
});

test('a library that did not answer is said, and the others are still counted', async () => {
  const { m } = make({ filmsFail: true, episodes: [episode('11', 's1', `${T}/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`)], onDisk: [`${T}/Made-Up Show/Season 01/Made-Up Show S01E01.mkv`] });
  const text = await m.section();
  assert.match(text, /Library 1 \(films\): Plex did not answer \(timeout\)$/m);
  assert.match(text, /Library 2 \(shows\): 1 file\(s\) in Plex; 0 not on the disk now/);
});

test('the look at the disk stops after its limit and says how many it looked at', async () => {
  const files = Array.from({ length: 30 }, (_, i) => film(String(i + 1), `${M}/Made-Up Film ${i + 1}/Made-Up Film ${i + 1}.mkv`));
  const { m } = make({ films: files, onDisk: files.map((f) => f.Media[0].Part[0].file), slowMs: 20 });
  m.diskLimitMs = 150;
  const t0 = Date.now();
  const text = await m.section();
  assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0} ms`);
  const n = Number(/Looked at (\d+) of 30 file\(s\) on the disk/.exec(text)?.[1]);
  assert.ok(n > 0 && n < 30, text);
  assert.match(text, /counts above are of the files looked at/);
});

test('a look at the disk that never answers is not waited for past the limit', async () => {
  const { m } = make({ films: [film('1', `${M}/Made-Up Film One/Made-Up Film One.mkv`)] });
  m.exists = () => new Promise(() => {});
  m.diskLimitMs = 100;
  const text = await m.section();
  assert.match(text, /Looked at 0 of 1 file\(s\) on the disk/);
});

test("a library that did not answer is said by the kind of failure only, never a path or a name from Plex's error", async () => {
  const body = `<html><body>Error reading ${M}/Made-Up Film One (2020)/Made Up Chronicles.mkv</body></html>`;
  const { m } = make({ filmsFail: new HttpError(500, body, 'http://127.0.0.1:32400/library/sections/1/all?type=1'), episodes: [] });
  const text = await m.section();
  assert.match(text, /^Library 1 \(films\): Plex did not answer \(HTTP 500\)$/m);
  assert.doesNotMatch(text, /Made|Up|Chronicles|Volumes|library\/|127\.0/);
  const { m: m2 } = make({ filmsFail: new TypeError('fetch failed'), episodes: [] });
  assert.match(await m2.section(), /^Library 1 \(films\): Plex did not answer \(no answer\)$/m);
});

test('the read of the libraries keeps to 25 s in all, the list of libraries included, and the disk to 15 s, inside the 45 s of a section', async () => {
  const { m, asked } = make({ films: [], episodes: [] });
  assert.equal(m.readLimitMs, 25_000);
  assert.equal(m.diskLimitMs, 15_000);
  assert.ok(m.readLimitMs + m.diskLimitMs <= 40_000);
  // Measured on the section's own clock (here one that stands still), never on the machine's: a busy machine that
  // stalls between two looks at the time changes nothing here.
  m.now = () => 5_000;
  await m.section();
  assert.deepEqual(asked.map((a) => Number(a.split(':')[2])), [25_000, 25_000]);
  // The list of libraries took most of it on that clock: each library gets what is left.
  const slow = make({ films: [], episodes: [] });
  let t = 0;
  slow.m.now = () => t;
  const plex = (slow.m as unknown as { plex: { sections: () => Promise<unknown> } }).plex;
  const sections = plex.sections;
  plex.sections = async () => ((t += 24_600), sections());
  await slow.m.section();
  assert.deepEqual(slow.asked.map((a) => Number(a.split(':')[2])), [400, 400]);
  // Past the limit already: each library is still asked, with the least limit there is.
  const late = make({ films: [], episodes: [] });
  let u = 0;
  late.m.now = () => u;
  const p2 = (late.m as unknown as { plex: { sections: () => Promise<unknown> } }).plex;
  const s2 = p2.sections;
  p2.sections = async () => ((u += 30_000), s2());
  await late.m.section();
  assert.deepEqual(late.asked.map((a) => Number(a.split(':')[2])), [1, 1]);
});

test('a look at a file, or at what a folder holds, that never answers is not waited for past the limit', async () => {
  const file = `${M}/Made-Up Film One/Made-Up Film One.mkv`;
  // The folder is there; the file look hangs.
  const a = make({ films: [film('1', file)] });
  a.m.exists = (p) => (p === file ? new Promise(() => {}) : Promise.resolve(true));
  a.m.diskLimitMs = 100;
  const t0 = Date.now();
  assert.match(await a.m.section(), /Looked at 0 of 1 file\(s\) on the disk/);
  // The file is not there, and the list of its folder hangs.
  const b = make({ films: [film('1', file)] });
  b.m.exists = (p) => Promise.resolve(p !== file);
  b.m.list = () => new Promise(() => {});
  b.m.diskLimitMs = 100;
  const text = await b.m.section();
  assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0} ms`);
  assert.match(text, /Looked at 1 of 1 file\(s\) on the disk/);
});
