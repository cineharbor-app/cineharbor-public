import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vpnVerdict } from '../src/stack/vpnverdict.ts';

// 1 December 2026: Home said "VPN disconnected — downloads stopped" while the downloads ran at 15 MB/s. The VPN's
// container is slow to answer exactly when its host is busy; an answer that did not come is no "down" (rule 6).

test('a healthy VPN container is up', () => {
  assert.equal(vpnVerdict({ health: 'healthy', exit: false, downloading: false }), 'up');
});

test('docker that did not answer about the VPN container tells nothing: not known, never down', () => {
  assert.equal(vpnVerdict({ health: '', exit: false, downloading: false }), 'unknown');
});

test('an unhealthy VPN whose address lookup works, or whose downloads are moving, is up: the downloads go only through it', () => {
  assert.equal(vpnVerdict({ health: 'unhealthy', exit: true, downloading: false }), 'up');
  assert.equal(vpnVerdict({ health: 'unhealthy', exit: false, downloading: true }), 'up');
});

test('an unhealthy or stopped VPN with no address and nothing moving is down', () => {
  assert.equal(vpnVerdict({ health: 'unhealthy', exit: false, downloading: false }), 'down');
  assert.equal(vpnVerdict({ health: 'exited', exit: false, downloading: false }), 'down');
  // The download program that could not be asked tells nothing either: down stays down only by the two looks above.
  assert.equal(vpnVerdict({ health: 'unhealthy', exit: false, downloading: null }), 'down');
});
