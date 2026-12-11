// The decisions behind the update banner and the Updates card (web/src/updates.ts): what a restart that is due
// waits for, and when the offer says it installs by itself after the viewing. Plain functions, tested here next
// to the screenshots that show them (Node reads the TypeScript file as it is, as viewing.test.mjs does).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restartWaits, installWaitsForViewing, versionToAwait, backOnVersion } from '../../web/src/updates.ts';

const calm = { state: 'idle', available: false, waitingFor: null };

test('a restart that waits says what it waits for, and only a restart', () => {
  assert.equal(restartWaits({ ...calm, state: 'restarting', waitingFor: 'viewing' }), 'viewing');
  assert.equal(restartWaits({ ...calm, state: 'restarting', waitingFor: 'organize_running' }), 'organize_running');
  assert.equal(restartWaits({ ...calm, state: 'restarting', waitingFor: 'library_switch_running' }), 'library_switch_running');
  assert.equal(restartWaits({ ...calm, state: 'restarting', waitingFor: null }), null, 'about to restart: "Restarting…" as before');
  assert.equal(restartWaits({ ...calm, state: 'downloading', waitingFor: 'viewing' }), null);
  assert.equal(restartWaits({ ...calm, state: 'restarting', waitingFor: 'lunch' }), null, 'a reason the page does not know');
});

test('an older Core that sends no waitingFor shows the screens as before', () => {
  assert.equal(restartWaits({ state: 'restarting' }), null);
  assert.equal(installWaitsForViewing({ state: 'idle', available: true }), false);
});

test('the offer says it installs by itself after the viewing only while a version is on offer and the install waits for it', () => {
  assert.equal(installWaitsForViewing({ state: 'idle', available: true, waitingFor: 'viewing' }), true);
  assert.equal(installWaitsForViewing({ state: 'idle', available: false, waitingFor: 'viewing' }), false);
  assert.equal(installWaitsForViewing({ state: 'restarting', available: true, waitingFor: 'viewing' }), false, 'a restart has its own sentence');
  assert.equal(installWaitsForViewing({ state: 'idle', available: true, waitingFor: null }), false);
});

test('after Install the page waits for the version Core names in its answer, not for the one it saw on offer', () => {
  // The offer on the page may be the other channel's, or older than what an install already on its way puts in place.
  assert.equal(versionToAwait({ ok: true, version: '0.9.240' }, { latest: '0.9.241' }), '0.9.240');
  assert.equal(versionToAwait({ ok: true }, { latest: '0.9.241' }), '0.9.241', 'an older Core names none: the one on offer');
  assert.equal(versionToAwait({ ok: true, version: '' }, { latest: '0.9.241' }), '0.9.241');
  assert.equal(versionToAwait({ ok: true }, { latest: null }), null);
});

test('the page reloads only once Core runs the version it waits for', () => {
  assert.equal(backOnVersion('0.9.240', '0.9.240'), true);
  assert.equal(backOnVersion('0.9.239', '0.9.240'), false, 'still the old version: Core has not restarted yet');
  assert.equal(backOnVersion('0.9.241', '0.9.240'), false);
  assert.equal(backOnVersion(undefined, '0.9.240'), false);
  assert.equal(backOnVersion('0.9.240', null), false, 'nothing named: no reload');
});
