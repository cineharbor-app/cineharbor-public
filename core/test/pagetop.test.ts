import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startsAtTop } from '../../web/src/pagetop.ts';

// Where a new page starts (web/src/pagetop.ts, docs/STATE-MACHINES.md 14.17).

test('a page reached by a move of the page itself starts at its top: a push or a replace to another path', () => {
  assert.equal(startsAtTop('PUSH', '/settings', '/movies'), true, 'an item of the bar, a link, a card');
  assert.equal(startsAtTop('REPLACE', '/movies', '/settings'), true, 'a row of the More sheet takes the place of its entry');
  assert.equal(startsAtTop('PUSH', '/movies', '/movies/7'), true, 'a title\'s card');
  assert.equal(startsAtTop('PUSH', '/', '/settings#viewing'), true, 'a link to a place inside another page');
});

test('Back and Forward are left to the browser: a pop never goes to the top', () => {
  assert.equal(startsAtTop('POP', '/movies/7', '/movies'), false);
  assert.equal(startsAtTop('POP', '/movies', '/movies/7'), false);
});

test('the same path again moves nothing, with or without another place inside it', () => {
  assert.equal(startsAtTop('PUSH', '/settings', '/settings'), false, 'the item of the page one is on');
  assert.equal(startsAtTop('PUSH', '/settings', '/settings#viewing'), false, 'a place inside the page');
  assert.equal(startsAtTop('REPLACE', '/settings#library-move', '/settings'), false);
  assert.equal(startsAtTop('REPLACE', '/movies?q=salt', '/movies?q=sal'), false, 'a query of the same page');
});
