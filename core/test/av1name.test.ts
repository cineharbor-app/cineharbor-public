// "Is this version AV1, by its name": Core (the pack chooser, the count of AV1 downloads) and the screen (the note
// in the lists of versions) must agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isAv1 } from '../src/engines/av1name.ts';

test('a version is AV1 when its name says AV1 as a word of its own', () => {
  assert.ok(isAv1('The.Lighthouse.Keepers.S03E06.2160p.WEB-DL.DDP5.1.AV1-GRP'));
  assert.ok(isAv1('Film 2024 1080p av1 opus'));
  assert.ok(!isAv1('The.Lighthouse.Keepers.S03E06.1080p.x265-GRP'));
  assert.ok(!isAv1('NAV1GATOR.2024.1080p.x264'));
  assert.ok(!isAv1('Film.2024.AV10.1080p'));
});

test('Core and the screen tell an AV1 version by the same test', () => {
  const rule = (file: string) => /isAv1 = \(title: string\) => (\/.*\/i)\.test\(title\)/.exec(fs.readFileSync(new URL(file, import.meta.url), 'utf8'))?.[1];
  assert.ok(rule('../src/engines/av1name.ts'));
  assert.equal(rule('../src/engines/av1name.ts'), rule('../../web/src/engineText.ts'));
});
