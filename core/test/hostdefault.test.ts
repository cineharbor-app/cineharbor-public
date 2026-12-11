import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHOICE_KEY, chosenHostId, hostChoice, onOrbstack, settleHostChoice, type HostId } from '../src/stack/hosts.ts';

// A new install is set up with Docker Desktop (the installer asks for it, and nothing installs or chooses OrbStack any
// more), so its first start saves Docker Desktop as the engines' host. An install that was set up before is read as it
// was stored: nothing saved means OrbStack there, as it always did, and a saved choice is never changed by a start (the
// move off OrbStack is the host switch's own, stack/hostswitch.ts, with the engines stopped and cleared first).
function world(saved: unknown) {
  const store = new Map<string, unknown>(saved === undefined ? [] : [[CHOICE_KEY, saved]]);
  const s = { get: <T>(k: string) => (store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void store.set(k, v) };
  hostChoice.store = s;
  return { store: s, map: store };
}

test('a new install runs its engines on Docker Desktop, and the choice is saved at once', () => {
  const w = world(undefined);
  assert.equal(chosenHostId(), 'orbstack', 'before: nothing saved is read as older versions stored it');
  assert.equal(settleHostChoice(w.store, { set: false }), 'docker-desktop');
  assert.equal(w.map.get(CHOICE_KEY), 'docker-desktop');
  assert.equal(chosenHostId(), 'docker-desktop');
  assert.equal(onOrbstack(), false);
});

test('a new install is set to Docker Desktop even on a Mac that has only OrbStack: nothing chooses OrbStack any more', async () => {
  // The choice no longer asks which apps are on the Mac at all.
  assert.equal(settleHostChoice.length, 2);
  const w = world(undefined);
  assert.equal(settleHostChoice(w.store, { set: false }), 'docker-desktop');
  assert.equal(chosenHostId(), 'docker-desktop');
});

test('an install set up before, with no choice saved, is read as OrbStack (what it ran on) until its move, and nothing is written', () => {
  const w = world(undefined);
  assert.equal(settleHostChoice(w.store, { set: true }), null);
  assert.equal(w.map.has(CHOICE_KEY), false, 'nothing is written');
  assert.equal(chosenHostId(), 'orbstack');
  assert.equal(onOrbstack(), true, 'its move to Docker Desktop is due');
});

test('a saved choice, `orbstack` from an older version included, is never changed by a start, set up or not', () => {
  for (const saved of ['orbstack', 'docker-desktop'] as HostId[]) {
    for (const set of [true, false]) {
      const w = world(saved);
      assert.equal(settleHostChoice(w.store, { set }), null);
      assert.equal(w.map.get(CHOICE_KEY), saved);
      assert.equal(chosenHostId(), saved);
      assert.equal(onOrbstack(), saved === 'orbstack');
    }
  }
});

test('a saved value that is no host is left as it is (read as OrbStack, as before), not replaced by a start', () => {
  const w = world('colima');
  assert.equal(settleHostChoice(w.store, { set: false }), null);
  assert.equal(w.map.get(CHOICE_KEY), 'colima');
  assert.equal(chosenHostId(), 'orbstack');
});
