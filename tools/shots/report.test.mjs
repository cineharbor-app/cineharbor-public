import { test } from 'node:test';
import assert from 'node:assert/strict';
import { problems } from './report.mjs';

const clean = { consoleErrors: [], pageErrors: [], failedRequests: [], missing: [], unused: [], pastCount: 0, cutTextCount: 0 };

test('a shot with nothing wrong has no problem, even with failed requests and console errors the state asked for', () => {
  assert.deepEqual(problems({ ...clean, failedRequests: ['GET /api/settings (net::ERR_EMPTY_RESPONSE)'], consoleErrors: ['x'] }), []);
});

test('an almost empty page is a problem', () => {
  assert.equal(problems({ ...clean, empty: true }).length, 1);
});

test('an override the page never asked for is a problem: the screen is not the state it names', () => {
  assert.match(problems({ ...clean, unused: ['/api/activity'] })[0], /nobody asked for.*\/api\/activity/);
});

test('text cut off at the side is a problem, though the page never scrolls sideways', () => {
  assert.match(problems({ ...clean, cutTextCount: 2, cutText: ['div "/Volumes/Library Disk/Downloads/Kib"'] })[0], /text cut off \(2\)/);
});

test('a box past the edge and a body wider than the screen are problems', () => {
  assert.equal(problems({ ...clean, pastCount: 1, past: ['div "x"'], wide: true, scrollWidth: 900 }).length, 2);
});

test('a shot not taken, a failed step and a page error each count', () => {
  assert.equal(problems({ ...clean, crashed: 'closed', stepError: 'nothing to tap', pageErrors: ['boom'] }).length, 3);
});

test('the selected tab scrolled out of sight in the menu is a problem: nobody sees which page they are on', () => {
  assert.match(problems({ ...clean, tabHidden: 'Settings' })[0], /selected tab.*out of sight.*Settings/);
  assert.deepEqual(problems({ ...clean, tabHidden: null }), []);
});

test('a closed select narrower than its chosen words is a problem: the words and their count are cut', () => {
  assert.match(problems({ ...clean, cutSelects: ['select "Languages not downloaded automatically (5)" (183 of 301 px)'] })[0], /closed select cuts its chosen words \(1\).*Languages not downloaded/);
  assert.deepEqual(problems({ ...clean, cutSelects: [] }), []);
});
