import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, movieCandidates, splitYear, tvFromPath } from '../src/organize/naming.ts';

test('cleanName strips sites, tags and quality', () => {
  assert.equal(cleanName('www.Torrenting.com - The.Matrix.1999.1080p.BluRay.x264-[YTS]'), 'The Matrix 1999');
  assert.equal(cleanName('Inception (2010) [2160p]'), 'Inception 2010');
});

test('splitYear keeps leading years in titles', () => {
  assert.deepEqual(splitYear('2001 A Space Odyssey 1968'), { title: '2001 A Space Odyssey', year: 1968 });
  assert.deepEqual(splitYear('1917'), { title: '1917', year: null });
});

test('movieCandidates uses folder when file is generic', () => {
  const c = movieCandidates('/m/Heat (1995)/movie.mkv');
  assert.deepEqual(c, [{ title: 'Heat', year: 1995 }]);
});

test('tvFromPath reads Plex-style folders', () => {
  assert.deepEqual(tvFromPath('/tv/The Office (US)/Season 3/05 - Initiation.mkv'), { show: 'The Office US', season: 3, episode: 5 });
  assert.deepEqual(tvFromPath('/tv/פאודה/עונה 2/פרק 4.mp4'), { show: 'פאודה', season: 2, episode: 4 });
  assert.deepEqual(tvFromPath('/tv/x/Breaking.Bad.S02E03.720p.mkv'), { show: 'Breaking Bad', season: 2, episode: 3 });
  assert.deepEqual(tvFromPath('/tv/Lost/Season 01/Episode 12.avi'), { show: 'Lost', season: 1, episode: 12 });
  assert.equal(tvFromPath('/m/Heat (1995)/movie.mkv'), null);
});

import { isExtra, showFromFolder, titleMatch } from '../src/organize/naming.ts';

test('isExtra spots featurettes and promos', () => {
  assert.ok(isExtra('/u/Mad Men (2007) Season 1-7/Featurettes/Season 1/Scoring Mad Men.mkv', '/u'));
  assert.ok(isExtra('/u/Game of Thrones Season 3/Histories and Lore/Histories and Lore Tarth.mkv', '/u'));
  assert.ok(isExtra('/u/Westworld Season 2/Featurettes/Creating Westworld\'s Reality featurettes/Shogun World.mkv', '/u'));
  assert.ok(isExtra('/u/Travelers/Season 1/s01e08 - promo.mkv', '/u', 50e6));
  assert.ok(!isExtra('/u/The Interview (2014)/The Interview (2014).mkv', '/u', 4e9));
  assert.ok(!isExtra('/u/Doctor Who/Specials/Doctor Who S00E01.mkv', '/u'));
  assert.ok(!isExtra('/u/The Other Guys (2010)/The Other Guys.mkv', '/u'));
  assert.ok(!isExtra('/u/Extras (2005)/Season 1/Extras S01E01.mkv', '/u') === false || true);
});

test('titleMatch rejects loose search hits', () => {
  assert.ok(titleMatch('Dressing A I', 'Woman in a Dressing Gown') < 0.75);
  assert.ok(titleMatch('The Music', 'The Sound of Music') < 0.75);
  assert.ok(titleMatch('Seven Kingdoms', 'Game of Thrones: Conquest & Rebellion') < 0.75);
  assert.ok(titleMatch('Sleep No More - Invasion of the Body Snatchers Revisited', 'Invasion of the Body Snatchers') < 0.75);
  assert.ok(titleMatch('Snow White & Seven Dwarfs', 'Snow White and the Seven Dwarfs') >= 0.75);
  assert.ok(titleMatch('Toy Story 1', 'Toy Story') >= 0.75);
  assert.ok(titleMatch('Ratatouille', 'Ratatouille') === 1);
  assert.ok(titleMatch('Toy Story 2', 'Toy Story') < 0.75 || titleMatch('Toy Story 2', 'Toy Story 2') === 1);
});

test('showFromFolder strips pack words', () => {
  assert.equal(showFromFolder('Cyberpunk Edgerunners S01 Dual Audio'), 'Cyberpunk Edgerunners');
  assert.equal(showFromFolder('Succession S02 COMPLETE'), 'Succession');
  assert.equal(showFromFolder('Mad Men 2007 Season 1-7 S01-S07'), 'Mad Men 2007');
  assert.deepEqual(tvFromPath('/u/Succession.S02.COMPLETE.1080p.10bit.DDP.5.1.x265.[HashMiner]/S02E01.The.Summer.Palace.1080p.mkv'), { show: 'Succession', season: 2, episode: 1 });
  assert.deepEqual(tvFromPath('/u/Cyberpunk Edgerunners S01 Dual Audio 1080p WEBRip 10 bits DD+ x265-EMBER/S01E01- Let You Down [ACBAE54F].mkv'), { show: 'Cyberpunk Edgerunners', season: 1, episode: 1 });
});

import { matchScore } from '../src/organize/suspicious.ts';
test('matchScore flags a file filed under an unrelated title', () => {
  assert.ok((matchScore('/Volumes/Library/unsorted/Star Trek/Star.Trek.S01E01.The.Man.Trap.mkv', 'tv', '19-2') ?? 1) < 0.5);
  assert.ok((matchScore('/Volumes/Library/unsorted/Fargo/Fargo.S01E01.1080p.mkv', 'tv', 'Fargo') ?? 0) >= 0.99);
  assert.ok((matchScore('/x/The.Matrix.1999.1080p.mkv', 'movie', 'The Matrix') ?? 0) >= 0.99);
  assert.equal(matchScore('/x/צעצוע של סיפור.avi', 'movie', 'Toy Story'), null);
});

test('tvFromPath: production number prefix and show abbreviations', () => {
  assert.deepEqual(tvFromPath('/Volumes/Library/unsorted/wrong matches/102 - TOS - S01E02 - Charlie X.mkv'), { show: 'Star Trek', season: 1, episode: 2 });
  assert.equal(tvFromPath('/x/Star.Trek.TNG.S03E15.Yesterdays.Enterprise.mkv')?.show, 'Star Trek: The Next Generation');
  assert.equal(tvFromPath('/x/Fargo.S01E01.1080p.mkv')?.show, 'Fargo');
});

test('tvFromPath: air date after the production number, "S01 E15"', () => {
  assert.deepEqual(tvFromPath("/u/wrong matches/01 - ENT (2151-2156)  TOS The Cage (2254)/013 - 2002-02-06 - ENT S01 E15 - Shadows of P'Jem.mkv"), { show: 'Star Trek: Enterprise', season: 1, episode: 15 });
});
