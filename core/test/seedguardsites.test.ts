// The seeding guard over the list of private sites: one guard owns the stored records, and
// Stop everything waits for the installed sites' guards through `duty().guardRan`. Made-up sites only: this test names no
// real one, and holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { duty, seedGuardsClash, sites, useSitesForTest } from '../src/sites/index.ts';
import { NO_DUTY, type Site } from '../src/sites/site.ts';

function site(id: string, o: { guard?: boolean; ran?: () => boolean } = {}): Site {
  return {
    id,
    label: id,
    names: {},
    tracker: (t) => t.includes(id),
    indexer: (n) => n.includes(id),
    definition: () => false,
    fromSite: async () => false,
    remembered: () => undefined,
    ...(o.guard ? { seedGuard: async () => ({ stop() {} }) } : {}),
    duty: { ...NO_DUTY, ...(o.ran ? { guardRan: o.ran } : {}) },
  };
}

test('this build runs at most one seeding guard: the guard keeps its records under shared keys, and two would write over each other', () => {
  assert.equal(seedGuardsClash(), false, 'two installed sites each start a seeding guard');
  assert.equal(seedGuardsClash(sites()), false);
  assert.equal(seedGuardsClash([site('alpha', { guard: true }), site('beta')]), false);
  assert.equal(seedGuardsClash([site('alpha', { guard: true }), site('beta', { guard: true })]), true);
  assert.equal(seedGuardsClash([]), false);
});

test('Stop everything waits for the seeding guards: no site, nothing to wait for; one site, its own guard; several, every guard', () => {
  const none = useSitesForTest([]);
  try {
    assert.equal(duty().guardRan?.() ?? true, true);
  } finally {
    none();
  }
  let ran = false;
  const one = useSitesForTest([site('alpha', { guard: true, ran: () => ran })]);
  try {
    assert.equal(duty().guardRan?.() ?? true, false);
    ran = true;
    assert.equal(duty().guardRan?.() ?? true, true);
  } finally {
    one();
  }
  let beta = false;
  const two = useSitesForTest([site('alpha', { ran: () => true }), site('beta', { ran: () => beta }), site('gamma')]);
  try {
    assert.equal(duty().guardRan?.(), false);
    beta = true;
    assert.equal(duty().guardRan?.(), true);
  } finally {
    two();
  }
});
