import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAv1 } from '../../web/src/engineText.ts';

// The lists of versions (web/src/components/ReleasesPanel.tsx, SeasonPacksPanel.tsx) put a quiet note under a
// version in AV1: the home's TVs may not play it as it is, and Plex then converts it while it plays. Names made up.

test('a version is noted as AV1 when its name says so as a word of its own, however the name separates its words', () => {
  for (const name of [
    'The.Copper.Kettle.2024.2160p.WEB-DL.DDP5.1.AV1-GRP',
    'The Copper Kettle 2024 1080p WEBRip AV1 Opus 5.1 [GRP]',
    'The.Copper.Kettle.S01E02.1080p.av1.10bit-GRP',
    'The_Copper_Kettle_2024_2160p_AV1_HDR',
    'The.Copper.Kettle.2024.2160p.WEB-DL.AV1',
  ])
    assert.equal(isAv1(name), true, name);
});

test('a version in another format is not noted, also when letters of its name happen to spell it', () => {
  for (const name of [
    'The.Copper.Kettle.2024.2160p.WEB-DL.DDP5.1.H.265-GRP',
    'The.Copper.Kettle.2024.1080p.BluRay.x264-GRP',
    'Nav1gator.2024.1080p.WEB-DL.H.264-GRP',
    'The.Copper.Kettle.2024.1080p.WEB-DL.H.264-AV1X',
    'The.Copper.Kettle.2024.1080p.WEB-DL.H.264-GRP.AV10',
    '',
  ])
    assert.equal(isAv1(name), false, name);
});
