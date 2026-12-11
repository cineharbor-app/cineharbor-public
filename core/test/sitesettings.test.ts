// A private site's settings' defaults are put among the shared ones where its keys stood:
// the stored settings and the answers keep their order whatever sites are installed. Made-up keys only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withSiteDefaults, type Settings } from '../src/settings.ts';

const base = { a: 1, b: 2, c: 3 } as unknown as Settings;
const keys = (s: Settings) => Object.keys(s);

test("with no private site the settings' defaults are the shared ones, in their order", () => {
  assert.deepEqual(withSiteDefaults(base, []), base);
  assert.deepEqual(keys(withSiteDefaults(base, [])), ['a', 'b', 'c']);
});

test("each site's defaults go after the key it names, in the sites' order; a key no longer there puts them at the end", () => {
  const one = [{ after: 'a', values: { x: 1 } }, { after: 'c', values: { y: 2, z: 3 } }] as never[];
  const two = [{ after: 'a', values: { w: 4 } }, { after: 'gone', values: { v: 5 } }] as never[];
  const out = withSiteDefaults(base, [...one, ...two]);
  assert.deepEqual(keys(out), ['a', 'x', 'w', 'b', 'c', 'y', 'z', 'v']);
  assert.deepEqual(out, { a: 1, x: 1, w: 4, b: 2, c: 3, y: 2, z: 3, v: 5 });
  assert.deepEqual(keys(base), ['a', 'b', 'c'], 'the shared defaults are not changed');
});
