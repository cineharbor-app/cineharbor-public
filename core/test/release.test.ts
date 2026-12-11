import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// What every release depends on: the three places that name the version agree, and the owner gets the
// "what's new" text in both languages. (A release with these out of step publishes the wrong notes, or none.)
const root = path.resolve(import.meta.dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
type Entry = { version: string; date: string; he: string[]; en: string[] };
const changelog = JSON.parse(read('changelog.json')) as Entry[];

test('the version in package.json, the newest "what\'s new" entry and the setup guide agree', () => {
  const version = (JSON.parse(read('package.json')) as { version: string }).version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(changelog[0].version, version, 'changelog.json must start with the entry of the version in package.json');
  const guide = read('docs/MAC-SETUP-HE.md');
  const named = [...guide.matchAll(/cineharbor-(\d+\.\d+\.\d+)-darwin/g)].map((m) => m[1]);
  assert.ok(named.length > 0, 'the setup guide names the package to download');
  for (const v of named) assert.equal(v, version, 'docs/MAC-SETUP-HE.md names another version');
});

test('package-lock.json names the version of package.json, in both of its version fields', () => {
  // `npm ci` and anyone reading the lockfile see the version being released, not one from long ago.
  const version = (JSON.parse(read('package.json')) as { version: string }).version;
  const lock = JSON.parse(read('package-lock.json')) as { version: string; packages: Record<string, { version?: string }> };
  assert.equal(lock.version, version, 'package-lock.json: "version"');
  assert.equal(lock.packages['']?.version, version, 'package-lock.json: packages[""].version');
});

test('every "what\'s new" entry has a version, a date and text in Hebrew and in English; versions only go up', () => {
  const num = (v: string) => v.split('.').map(Number).reduce((a, n) => a * 1000 + n, 0);
  for (const [i, e] of changelog.entries()) {
    assert.match(e.version, /^\d+\.\d+\.\d+$/, `entry ${i}`);
    assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/, e.version);
    assert.ok(Array.isArray(e.he) && e.he.length > 0 && e.he.every((x) => typeof x === 'string' && x.trim()), `${e.version}: Hebrew text`);
    assert.ok(Array.isArray(e.en) && e.en.length > 0 && e.en.every((x) => typeof x === 'string' && x.trim()), `${e.version}: English text`);
    if (i > 0) assert.ok(num(changelog[i - 1].version) > num(e.version), `${changelog[i - 1].version} must be newer than ${e.version}`);
  }
});

test('the newest entry says the same number of things in both languages', () => {
  // (Older entries are left as they are.)
  assert.equal(changelog[0].he.length, changelog[0].en.length, `${changelog[0].version}: one English line for each Hebrew line`);
});
