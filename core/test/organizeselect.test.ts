import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowsSelectAllTicks } from '../../web/src/organizeselect.ts';

// The Organize page's "Select all" (web/src/organizeselect.ts): no React, so it runs here.
const row = (id: number, reason: string) => ({ id, reason, selected: false });

test('"Select all" on the Clean up tab skips the copies already in CineHarbor; only a tap on such a row ticks it', () => {
  const tab = [row(1, 'junk_file'), row(2, 'already_in_library'), row(3, 'below_rules'), row(4, 'duplicate_lower_quality'), row(5, 'already_in_library'), row(6, 'sample')];
  assert.deepEqual(rowsSelectAllTicks(tab).map((r) => r.id), [1, 3, 4, 6]);
  // A tab of nothing but such copies: "Select all" ticks nothing.
  assert.deepEqual(rowsSelectAllTicks([row(2, 'already_in_library'), row(5, 'already_in_library')]), []);
});
