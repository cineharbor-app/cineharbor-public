// The owner's screen (Dec 5): the show page's the private site list for a 1993 show offered only its 2023 revival ("<Show>.2023.S01…"),
// another show of the same name, each with a Download button. A release whose name carries a year that is not the show's
// own (one year either way: first aired against made) is another show: never offered, never picked by itself. A name
// with no year stays offered. Names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { aboutShow } = await import('../src/engines/seriespacks.ts');
const { packChoice } = await import('../src/engines/seasonpacks.ts');
const { otherShowYear } = await import('../src/engines/namesake.ts');

test('a pack named with another year is another show; the show\'s own year, one year off, or no year at all is this one', () => {
  assert.equal(aboutShow('Harbor.Lights.2024.S01-S02.1080p.WEB-DL.x264-GRP', 'Harbor Lights (1991)'), false);
  assert.equal(aboutShow('Harbor.Lights.2024.S01-S02.1080p.WEB-DL.x264-GRP', 'Harbor Lights', 1991), false);
  assert.equal(aboutShow('Harbor.Lights.1991.S01-S07.1080p.BluRay.x265-GRP', 'Harbor Lights (1991)'), true);
  assert.equal(aboutShow('Harbor Lights (1992) Complete Series 720p', 'Harbor Lights', 1991), true);
  assert.equal(aboutShow('Harbor.Lights.S01-S07.1080p.BluRay.x265-GRP', 'Harbor Lights (1991)'), true);
  // A year after the season part is a date of the release, not the show's name.
  assert.equal(otherShowYear('Harbor.Lights.S01-S07.Remastered.2024.1080p', 1991), false);
});

test('the automatic season-pack choice never takes the namesake, however well seeded', () => {
  const r = (title: string, seeders: number) => ({ guid: title, indexerId: 1, indexer: 'PublicSite', title, seeders, fullSeason: true, protocol: 'torrent', approved: true });
  const c = packChoice([r('Harbor.Lights.2024.S01.1080p.WEB-DL-GRP', 300), r('Harbor.Lights.S01.1080p.BluRay-GRP', 12)], 0, false, { title: 'Harbor Lights', year: 1991 });
  assert.equal(c?.pack.title, 'Harbor.Lights.S01.1080p.BluRay-GRP');
});
