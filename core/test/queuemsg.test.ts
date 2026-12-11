import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alreadyInLibrary, blockedButImported, summarizeMessages } from '../src/engines/queuemsg.ts';

const ALREADY = (t: string) => `Episode file already imported at 11/08/2026 ${t}`;
const ALL = 'Single episode file contains all episodes in seasons. Review file name or manually import';

test('queue messages: the same message with different times is shown once, with a count', () => {
  assert.equal(summarizeMessages([ALREADY('08:14:28'), ALREADY('08:14:55'), ALL, ALREADY('08:30:07'), ALL]), `Episode file already imported (×3) · ${ALL} (×2)`);
  assert.equal(summarizeMessages([]), null);
});

test('already in the library: only "already imported" and files Sonarr cannot place, at least one imported', () => {
  assert.equal(alreadyInLibrary([ALREADY('08:14:28'), ALL]), true);
  assert.equal(alreadyInLibrary([ALL]), false);
  assert.equal(alreadyInLibrary([ALREADY('08:14:28'), 'Not an upgrade for existing episode file(s)']), false);
});

test('blockedButImported: whole downloads only, blocked in every record', () => {
  const rec = (id: number, d: string, state: string, msgs: string[]) => ({ id, downloadId: d, seriesId: 5, episodeId: id, trackedDownloadState: state, statusMessages: [{ messages: msgs }] });
  const out = blockedButImported([
    rec(1, 'A', 'importBlocked', [ALREADY('08:00:00'), ALL]),
    rec(2, 'A', 'importBlocked', [ALREADY('08:01:00')]),
    rec(3, 'B', 'importBlocked', [ALREADY('08:00:00')]),
    rec(4, 'B', 'downloading', []),
    rec(5, 'C', 'importBlocked', ['Not an upgrade']),
  ]);
  assert.deepEqual(out.map((g) => [g.downloadId, g.recs.map((r) => r.id)]), [['a', [1, 2]]]);
});
