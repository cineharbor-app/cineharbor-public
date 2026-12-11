import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineCategory, engineKindOf, isEngineCategory, slugOfCategory } from '../src/engines/categories.ts';
import { diskSlug } from '../src/stack/layout.ts';
import { registerLibraryDisks } from '../src/notify/imports.ts';

// The disks of the library now (each test of this file names its own).
const listed = (...slugs: string[]) => registerLibraryDisks(() => slugs.map((slug) => ({ slug, root: `/Volumes/${slug}/CineHarbor` })));

test("an engine category is Main's tv and movies or a disk's tv-<slug> and movies-<slug>, nothing else", () => {
  listed('birch-disk', 'alder-2');
  for (const c of ['tv', 'movies', 'tv-birch-disk', 'movies-birch-disk', 'tv-alder-2']) assert.ok(isEngineCategory(c), c);
  for (const c of ['', null, undefined, 'tvs', 'movie', 'tv-', 'cineharbor-own', 'cineharbor-packs', 'radarr', 'TV', 'tv-Birch']) assert.ok(!isEngineCategory(c), String(c));
  assert.equal(engineCategory('tv'), 'tv');
  assert.equal(engineCategory('movie', 'birch-disk'), 'movies-birch-disk');
  assert.equal(engineKindOf('movies-birch-disk'), 'movie');
  assert.equal(engineKindOf('tv-birch-disk'), 'tv');
  assert.equal(engineKindOf('cineharbor-packs'), null);
  assert.equal(slugOfCategory('tv-birch-disk'), 'birch-disk');
  assert.equal(slugOfCategory('movies'), null);
});

test('no per-disk category starts with `cineharbor-`, whatever the disk is called', () => {
  for (const name of ['CineHarbor', 'cineharbor-x', 'Birch Disk', 'Main', '!!', 'אלון', 'CineHarbor Packs']) {
    const slug = diskSlug(name, []);
    listed(slug);
    for (const kind of ['tv', 'movie'] as const) {
      const c = engineCategory(kind, slug);
      assert.ok(!c.startsWith('cineharbor-'), c);
      assert.ok(isEngineCategory(c), `${name} → ${c} is followed like Main's`);
    }
  }
});

test('a disk category counts only for a disk listed in the library now: a look-alike category of no disk is left alone', () => {
  listed('birch-disk');
  assert.ok(isEngineCategory('tv-birch-disk'));
  assert.ok(!isEngineCategory('tv-hd'), 'somebody\'s own category of that shape');
  assert.ok(!isEngineCategory('movies-4k'));
  assert.equal(engineKindOf('movies-4k'), null);
  assert.equal(slugOfCategory('tv-hd'), null);
  // A disk taken out of the library: its categories are no longer the engines'.
  listed();
  assert.ok(!isEngineCategory('tv-birch-disk'));
  assert.ok(isEngineCategory('tv') && isEngineCategory('movies'), "Main's always");
});
