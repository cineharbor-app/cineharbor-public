import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { identityName, looksLikeEpisode, scanFolders } from '../src/organize/scanner.ts';
import { alignSubtitles, moveInto, removeEmptyDirs } from '../src/organize/organizer.ts';

// Every folder made here is removed when this file's tests are over. One test writes a 64 MB file: left behind,
// each run cost 64 MB of the machine's temp folder (17 GB after a day of runs, and then nothing could be written).
const made: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-org-'));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const touch = (p: string, size = 10) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, Buffer.alloc(size)));

test('scanner finds videos with their subtitles, flags samples and junk, skips hidden and excluded folders', () => {
  const d = tmp();
  touch(`${d}/Films/Dune.2021.2160p/Dune.2021.2160p.mkv`);
  touch(`${d}/Films/Dune.2021.2160p/Dune.2021.2160p.he.srt`);
  touch(`${d}/Films/Dune.2021.2160p/sample.mkv`);
  touch(`${d}/Films/Dune.2021.2160p/info.nfo`);
  touch(`${d}/.hidden/x.mkv`);
  touch(`${d}/CineHarbor/Movies/a.mkv`);
  const r = scanFolders([d], [`${d}/CineHarbor`]);
  assert.deepEqual(r.videos.map((v) => path.basename(v.path)), ['Dune.2021.2160p.mkv']);
  assert.deepEqual(r.videos[0].subtitles.map((s) => path.basename(s)), ['Dune.2021.2160p.he.srt']);
  assert.deepEqual(r.junk.map((j) => [path.basename(j.path), j.reason]).sort(), [['info.nfo', 'junk_file'], ['sample.mkv', 'sample']]);
});

test('episode detection and identity name from folder for generic file names', () => {
  assert.equal(looksLikeEpisode('/x/Show.S02E05.mkv'), true);
  assert.equal(looksLikeEpisode('/x/Show/Season 2/05.mkv'), true);
  assert.equal(looksLikeEpisode('/x/Movie.2020.mkv'), false);
  assert.equal(identityName('/x/Heat.1995.1080p.BluRay/movie.mkv'), 'Heat.1995.1080p.BluRay');
  assert.equal(identityName('/x/y/Heat.1995.1080p.BluRay.x264-GRP.mkv'), 'Heat.1995.1080p.BluRay.x264-GRP');
});

test('subtitles renamed to the video name with language; TV matched by episode', () => {
  const d = tmp();
  touch(`${d}/Movie (2020) - Bluray-1080p.mkv`);
  touch(`${d}/Old.Release.Name.HEB.srt`);
  alignSubtitles(d);
  assert.ok(fs.existsSync(`${d}/Movie (2020) - Bluray-1080p.he.srt`));
  const s = tmp();
  touch(`${s}/Show - S01E01 - A.mkv`);
  touch(`${s}/Show - S01E02 - B.mkv`);
  touch(`${s}/show.s01e02.english.srt`);
  alignSubtitles(s);
  assert.ok(fs.existsSync(`${s}/Show - S01E02 - B.en.srt`));
});

test('moveInto never overwrites; empty folders removed only below the scan root', async () => {
  const d = tmp();
  touch(`${d}/src/a/b/file.mkv`);
  touch(`${d}/dest/file.mkv`);
  await moveInto([`${d}/src/a/b/file.mkv`], `${d}/dest`);
  assert.equal(fs.readdirSync(`${d}/dest`).length, 2);
  removeEmptyDirs(`${d}/src/a/b`, [`${d}/src`]);
  assert.equal(fs.existsSync(`${d}/src/a`), false);
  assert.equal(fs.existsSync(`${d}/src`), true, 'scan root itself is kept');
});

/** Makes a rename of `src` fail as it does between two disks on the Mac, for the length of `fn`. */
async function asIfOtherDisk(src: string, fn: () => Promise<void>, rmFails = false) {
  const realRename = fs.renameSync;
  const realRm = fs.rmSync;
  (fs as { renameSync: unknown }).renameSync = (a: fs.PathLike, b: fs.PathLike) => {
    if (String(a) === src) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
    return realRename(a, b);
  };
  if (rmFails)
    (fs as { rmSync: unknown }).rmSync = (p: fs.PathLike, o?: fs.RmOptions) => {
      if (String(p) === src) throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
      return realRm(p, o);
    };
  try {
    await fn();
  } finally {
    (fs as { renameSync: unknown }).renameSync = realRename;
    (fs as { rmSync: unknown }).rmSync = realRm;
  }
}

test('a move from another disk copies without freezing Core, and the file arrives whole with the source removed', async () => {
  const d = tmp();
  const src = `${d}/Other/Big.Movie.2020.2160p.mkv`;
  touch(src, 64 * 1024 * 1024);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    await asIfOtherDisk(src, () => moveInto([src], `${d}/Main/Big Movie (2020)`));
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks > 0, 'no timer could run during the copy: the whole Core was frozen');
  assert.equal(fs.statSync(`${d}/Main/Big Movie (2020)/Big.Movie.2020.2160p.mkv`).size, 64 * 1024 * 1024);
  assert.equal(fs.existsSync(src), false);
});

test('a move from a disk the Mac cannot write to leaves no copy behind, however often it is tried', async () => {
  const d = tmp();
  const src = `${d}/NTFS/Heat.1995.1080p.mkv`;
  const dest = `${d}/Main/Heat (1995)`;
  touch(src, 1000);
  await asIfOtherDisk(
    src,
    async () => {
      for (let i = 0; i < 2; i++) await assert.rejects(moveInto([src], dest)); // the Apply, then a retry after a new scan
    },
    true,
  );
  assert.deepEqual(fs.existsSync(dest) ? fs.readdirSync(dest) : [], []);
  assert.ok(fs.existsSync(src), 'the source is untouched');
});

test('a file is never moved into a folder of a disk that is not connected: no folder is made in the disk\'s place', async () => {
  const d = tmp();
  touch(`${d}/src/Film.2020.mkv`);
  // The path of a disk that is away: under /Volumes, and no disk (true on any machine).
  const away = `/Volumes/ch-test-not-there/${process.pid}-${Date.now()}`;
  // The library disk dropped off after Apply checked it: making the title's folder now would put it (and
  // then the file itself) on the Mac's own disk, and the real disk would come back as "<name> 1".
  await assert.rejects(moveInto([`${d}/src/Film.2020.mkv`], `${away}/CineHarbor/Movies/Film (2020)`), /disk_missing/);
  assert.equal(fs.existsSync(away), false);
  assert.ok(fs.existsSync(`${d}/src/Film.2020.mkv`), 'the file stays where it was');
});
