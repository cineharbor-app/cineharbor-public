// The guide to moving to a new Mac (docs/MOVE-MAC-HE.md) as the page shows it (web/src/moveguidetext.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guideText } from '../../web/src/moveguidetext.ts';

const file = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'docs', 'MOVE-MAC-HE.md'), 'utf8');
const marks = /^\s*(<!-- \/?site -->|<!-- public|public -->)\s*$/m;

test('the page shows the guide with no mark, and never a line hidden from the page', () => {
  const md = ['a', '<!-- site -->', 'the site', '<!-- /site -->', '<!-- public', 'hidden', 'public -->', 'b'].join('\n');
  assert.equal(guideText(md), ['a', 'the site', 'b'].join('\n'));
  assert.doesNotMatch(guideText(file), marks);
  // A guide with nothing marked is shown as it is.
  assert.equal(guideText('a\nb\n'), 'a\nb\n');
  assert.match(guideText(file), /עושה גיבוי מלא/, "the backup is in the guide's first step");
});
