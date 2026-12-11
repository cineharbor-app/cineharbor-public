import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NEVER_DOWNLOAD, neverDownloaded } from '../src/engines/provision.ts';

// qBittorrent's "excluded file names" (NEVER_DOWNLOAD, given to it by provision.ts) are matched against every folder
// of a file's path, the torrent's top folder too: measured on the real engine (qBittorrent 5.3.0) by the release gate
// of 0.9.234, where a release named "…-www.site.com" had every file switched off, and a file under "Extras/setup.exe/"
// was switched off too. The pack rule (`neverDownloaded`, partialpack.ts) must agree with the engine.

test('a release whose name ends with a site\'s name ("…-www.site.com") is not switched off: "*.com" is not on the list any more, the other program types are', () => {
  assert.ok(!NEVER_DOWNLOAD.includes('*.com'));
  for (const p of ['*.exe', '*.scr', '*.bat', '*.cmd', '*.lnk', '*.msi', '*.vbs', '*.ps1', '*.jar', '*.apk', '*.pif', '*.cpl']) assert.ok(NEVER_DOWNLOAD.includes(p), p);
  assert.equal(neverDownloaded('Gate.Root.S01.1080p-www.site.com/gate.root.s01.rar'), false);
  assert.equal(neverDownloaded('Show.S01.1080p/www.site.com/readme.txt'), false);
  assert.equal(neverDownloaded('Show.S01.1080p/Visit.www.site.com'), false);
});

test('a file inside a folder named like a program is one the download engine never downloads, as the engine reads every folder of its path, the top folder too', () => {
  assert.equal(neverDownloaded('Show.S01.1080p/Extras/setup.exe/notes.txt'), true);
  assert.equal(neverDownloaded('Show.S01.1080p-setup.exe/show.s01.rar'), true);
  assert.equal(neverDownloaded('Show.S01.1080p/Visit.our.site.lnk'), true);
  assert.equal(neverDownloaded('Visit.our.site.lnk'), true); // a torrent of one file: its name alone
  assert.equal(neverDownloaded('Show.S01.1080p/Extras/notes.txt'), false);
  assert.equal(neverDownloaded('Show.S01.1080p/show.s01.rar'), false);
  // Windows-style separators in a name are folders too.
  assert.equal(neverDownloaded('Show.S01.1080p\\Run.BAT\\notes.txt'), true);
});

test('the never-download check ignores letter case, in a file\'s name and in its folders', () => {
  assert.equal(neverDownloaded('Show.S01.1080p/EXTRAS/SETUP.EXE/notes.txt'), true);
  assert.equal(neverDownloaded('Show.S01.1080p/VISIT.OUR.SITE.LNK'), true);
  assert.equal(neverDownloaded('Show.S01.1080p/Setup.Exe'), true);
  assert.equal(neverDownloaded('SHOW.S01.1080P-WWW.SITE.COM/SHOW.S01.RAR'), false);
});
