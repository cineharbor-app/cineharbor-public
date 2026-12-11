import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEPT_SHAPES, fingerprintOf } from '../src/engines/keptshape.ts';
import { PERSISTED_ROUTES } from '../src/engines/keptdisk.ts';

// The kept page answers are brought back after an update's restart, by the new version, for the new page
// (engines/keptshape.ts). An answer whose shape changed with no new shape number would reach a page that cannot read
// it: this test makes that change impossible to forget.

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

test('every kept answer still has the shape its number says: a changed answer type needs a new shape number', () => {
  const wrong: string[] = [];
  for (const [route, s] of Object.entries(KEPT_SHAPES)) {
    const now = fingerprintOf(s.types, ROOT);
    if (now !== s.fingerprint) wrong.push(`the answer of ${route} changed shape: bump its shape number (now ${s.shape}) and update the fingerprint to '${now}' (core/src/engines/keptshape.ts)`);
  }
  assert.deepEqual(wrong, []);
});

test('every route written to disk has a shape number, and only those', () => {
  assert.deepEqual(Object.keys(KEPT_SHAPES).sort(), [...PERSISTED_ROUTES].sort());
});

test('the fingerprint follows a field added to an answer type (also in a type it uses), and not a comment or a blank line', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ch-keptshape-'));
  const types = KEPT_SHAPES['GET /api/movie/:id'].types;
  const copy = (edit: (t: string) => string = (t) => t) => {
    for (const t of [...types, 'web/src/facts.ts#TitleFacts', 'web/src/stale.ts#StaleMarks']) {
      const file = t.split('#')[0];
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), edit(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    }
    return fingerprintOf(types, root);
  };
  const same = copy();
  assert.equal(same, KEPT_SHAPES['GET /api/movie/:id'].fingerprint);
  // A comment and blank lines: the same shape.
  assert.equal(copy((t) => t.replace('export interface MovieDetail', '/** A note. */\n\n// another\nexport interface MovieDetail')), same);
  // A field of the page's own type.
  assert.notEqual(copy((t) => t.replace('  runtime: number | null;', '  runtime: number | null;\n  rating: number;')), same);
  // A field retyped in a type it extends (LibraryItem, TmdbExtra), and in one it imports from another file (TitleFacts).
  assert.notEqual(copy((t) => t.replace('  sizeOnDisk: number;\n  episodes?', '  sizeOnDisk: string;\n  episodes?')), same);
  assert.notEqual(copy((t) => t.replace('  backdrop: string | null;\n  /** Where', '  backdrop: string;\n  /** Where')), same);
  const facts = path.join(root, 'web/src/facts.ts');
  const before = fs.readFileSync(facts, 'utf8');
  fs.writeFileSync(facts, before.replace(/export (interface|type) TitleFacts\b[^{]*\{/, (m) => `${m}\n  extraField: number;`));
  assert.notEqual(fingerprintOf(types, root), same);
});
