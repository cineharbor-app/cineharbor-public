import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerOrder } from '../../web/src/answerorder.ts';

// The page's rule for status answers that come back out of order (web/src/answerorder.ts, used by usePoll):
// no React, so it runs here.

test('a poll answer older than the last one shown is dropped', () => {
  const o = answerOrder();
  const slow = o.send();
  const quick = o.send();
  assert.equal(quick(), true);
  assert.equal(slow(), false, 'the slow answer would bring back for a moment what was already gone');
});

test('a save\'s own answer is not overwritten by a poll that was sent before the save answered', () => {
  // The owner unticks "before everyone else": the save answers with the new status, while a poll sent
  // before that answer still carries the old choice. Shown, it would tick the box again for a moment.
  const o = answerOrder();
  const before = o.send();
  o.applied();
  assert.equal(before(), false);
  const after = o.send();
  assert.equal(after(), true, 'a poll sent after the save is newer, and shown');
});
