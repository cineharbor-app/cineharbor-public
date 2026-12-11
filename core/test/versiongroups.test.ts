// "Available versions" (web/src/components/ReleasesPanel.tsx): one card for one version, and "1 seeder". Names made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupVersions, seedersKey } from '../../web/src/versiongroups.ts';

const GB = 1024 ** 3;
const v = (title: string, size: number, seeders: number | null, indexer: string, rejections: string[] = []) => ({ title, size, seeders, indexer, rejected: rejections.length > 0, rejections });

test('the same version on three sites, its name with dots on one and spaces on another, is one card shown by the site with the most sources', () => {
  const g = groupVersions([
    v('The.Copper.Kettle.S01E02.1080p.WEB-DL.DDP5.1-GRP', 1.8 * GB, 4, 'SiteA'),
    v('The Copper Kettle S01E02 1080p WEB DL DDP5 1 GRP', 1.8 * GB * 1.005, 31, 'SiteB'),
    v('the_copper_kettle_s01e02_1080p_web-dl_ddp5.1-grp', 1.8 * GB, 9, 'SiteC'),
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].main.indexer, 'SiteB');
  assert.deepEqual(g[0].also, ['SiteA', 'SiteC']);
});

test('a name that differs by one word, a size that differs, or another verdict stays a card of its own', () => {
  const g = groupVersions([
    v('The.Copper.Kettle.S01E02.1080p.WEB-DL-GRP', 1.8 * GB, 4, 'SiteA'),
    v('The.Copper.Kettle.S01E02.1080p.WEBRip-GRP', 1.8 * GB, 4, 'SiteB'),
    v('The.Copper.Kettle.S01E02.1080p.WEB-DL-GRP', 5.1 * GB, 4, 'SiteC'),
    v('The.Copper.Kettle.S01E02.1080p.WEB-DL-GRP', 1.8 * GB, 4, 'SiteD', ['Not wanted in profile']),
  ]);
  assert.equal(g.length, 4);
  assert.deepEqual(g.map((x) => x.also), [[], [], [], []]);
});

test('one seeder is said as one, more as many', () => {
  assert.equal(seedersKey(1), 'detail.oneSeeder');
  assert.equal(seedersKey(0), 'detail.nSeeders');
  assert.equal(seedersKey(12), 'detail.nSeeders');
});
