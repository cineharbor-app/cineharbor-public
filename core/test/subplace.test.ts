// The guard of every path the subtitle engine names (engines/subplace.ts): only a library disk's own Movies or TV
// folder. With Core's real mapping of the engines' mounts (toHostPath) over made-up disks in a temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { hostInLibrary, libraryPlace, plainEnginePath } from '../src/engines/subplace.ts';
import { registerLibraryDisks, toHostPath } from '../src/notify/imports.ts';

const base = path.join(os.tmpdir(), 'ch-subplace');
const root = path.join(base, 'Library');
const extra = path.join(base, 'Disk2');
const outside = path.join(base, 'Outside');
const place = (p: unknown) => {
  registerLibraryDisks(() => [{ slug: 'disk2', root: extra }]);
  return libraryPlace(p, { hostPath: (x) => toHostPath(x, root), roots: () => [root, extra] });
};

test('a subtitle file under a library disk’s own Movies or TV folder is in the library, on the main disk and on another library disk', () => {
  assert.equal(place('/data/Movies/A (2020)/A (2020).he.srt'), path.join(root, 'Movies/A (2020)/A (2020).he.srt'));
  assert.equal(place('/data/TV/Show/Season 01/Show - S01E01.he.srt'), path.join(root, 'TV/Show/Season 01/Show - S01E01.he.srt'));
  assert.equal(place('/disks/disk2/Movies/B/B.he.srt'), path.join(extra, 'Movies/B/B.he.srt'));
  // A folder is judged the same way as a file.
  assert.equal(place('/data/Movies/A (2020)'), path.join(root, 'Movies/A (2020)'));
});

test('a path under the downloads folder of any disk is never in the library: a seeded torrent’s own file is not ours to touch', () => {
  for (const p of ['/data/.downloads/Some.Torrent/Some.Torrent.he.srt', '/disks/disk2/.downloads/T2/T2.he.srt', '/data/Movies/.downloads/x/x.he.srt', '/data/Movies/A/.downloads/x.he.srt'])
    assert.equal(place(p), null, p);
  assert.equal(hostInLibrary(path.join(root, '.downloads/T/T.he.srt'), [root]), false);
  assert.equal(hostInLibrary(path.join(root, 'Movies/.downloads/T.he.srt'), [root]), false);
});

test('a path that climbs out with "..", has an empty part, or is no plain absolute path is refused before it is mapped anywhere', () => {
  for (const p of ['/data/../Outside/C/C.he.srt', '/data/Movies/../../Outside/D/D.he.srt', '/data/Movies/A/../A/A.he.srt', '/data//Movies/A/A.he.srt', '/data/Movies/A/./A.he.srt', 'data/Movies/A/A.he.srt', '', '/', '/data', null, 7, undefined]) {
    assert.equal(plainEnginePath(p), null, String(p));
    assert.equal(place(p), null, String(p));
  }
});

test('a place outside every library disk, a disk no longer in the list, the library’s own top folder and the Organize folder beside Movies and TV are not in the library', () => {
  for (const p of [path.join(outside, 'E/E.he.srt'), '/disks/gone/Movies/G/G.he.srt', '/data/x.he.srt', '/data/Organize/x/x.he.srt', '/data/Unsorted/x.he.srt', '/data/MoviesOld/x/x.he.srt', '/config/x.he.srt'])
    assert.equal(place(p), null, p);
  // With no library folder known, nothing is in the library.
  assert.equal(libraryPlace('/data/Movies/A/A.he.srt', { hostPath: () => null, roots: () => [] }), null);
  assert.equal(hostInLibrary(path.join(root, 'Movies/A/A.he.srt'), []), false);
  // Never by the look of the engine's path alone: a mapping that leads elsewhere is refused.
  assert.equal(libraryPlace('/data/Movies/A/A.he.srt', { hostPath: () => path.join(outside, 'Movies/A/A.he.srt'), roots: () => [root] }), null);
});

test('a title or a file whose name begins with a dot (".hack") is in the library like any other; only a part that bears the downloads folder’s own name is refused', () => {
  assert.equal(place('/data/TV/.hack/Season 01/.hack - S01E01.he.srt'), path.join(root, 'TV/.hack/Season 01/.hack - S01E01.he.srt'));
  assert.equal(place('/data/Movies/..Baby (2020)/..Baby (2020).he.srt'), path.join(root, 'Movies/..Baby (2020)/..Baby (2020).he.srt'));
  assert.equal(place('/disks/disk2/Movies/.hidden/x.he.srt'), path.join(extra, 'Movies/.hidden/x.he.srt'));
  for (const p of ['/data/.downloads/.hack/x.he.srt', '/data/TV/.downloads/x.he.srt', '/data/TV/.hack/.downloads/x.he.srt']) assert.equal(place(p), null, p);
});

test('a path through another disk’s downloads folder or Core’s own folder is never in the library, wherever it sits', () => {
  for (const p of ['/disks/disk2/.disk-downloads/T2/T2.he.srt', '/disks/disk2/Movies/.disk-downloads/x.he.srt', '/data/TV/Show/.disk-downloads/x.he.srt', '/disks/disk2/Movies/.cineharbor/link-probe', '/data/.cineharbor/mount-1'])
    assert.equal(place(p), null, p);
  assert.equal(hostInLibrary(path.join(extra, 'Movies/.disk-downloads/T.he.srt'), [root, extra]), false);
  assert.equal(hostInLibrary(path.join(extra, 'TV/.cineharbor/x'), [root, extra]), false);
});
