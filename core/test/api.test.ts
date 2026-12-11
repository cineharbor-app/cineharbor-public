import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildServer } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { SecretsStore } from '../src/secrets.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('settings default and update round-trip', async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });

  const initial = await app.inject({ method: 'GET', url: '/api/settings' });
  assert.equal(initial.json().setupComplete, false);
  assert.equal(initial.json().language, 'he');

  const updated = await app.inject({
    method: 'PATCH',
    url: '/api/settings',
    payload: { language: 'en', bogus: 1 },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().language, 'en');
  assert.equal('bogus' in updated.json(), false);

  const bad = await app.inject({
    method: 'PATCH',
    url: '/api/settings',
    payload: { libraryRoot: '/Volumes/DoesNotExist/CineHarbor' },
  });
  assert.equal(bad.statusCode, 400);

  await app.close();
  db.close();
});

test('migrations are idempotent', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-')), 'db.sqlite');
  const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const first = openDb(file);
  const v = version(first);
  assert.ok(v >= 2);
  first.close();
  const second = openDb(file);
  assert.equal(version(second), v);
  second.close();
});

test('secrets are generated once and never exposed in settings', async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  const a = new SecretsStore(db).get();
  const b = new SecretsStore(db).get();
  assert.equal(a.sonarrApiKey, b.sonarrApiKey);
  assert.match(a.radarrApiKey, /^[0-9a-f]{32}$/);
  const settings = await app.inject({ method: 'GET', url: '/api/settings' });
  assert.ok(!settings.body.includes(a.sonarrApiKey));
  await app.close();
  db.close();
});

import { movieReleaseDate } from '../src/routes/library.ts';
test('movieReleaseDate: first release, not a decades-later 4K/digital date', () => {
  assert.equal(movieReleaseDate({ year: 1976, digitalRelease: '2026-03-01T00:00:00Z' }), '1976-01-01');
  assert.equal(movieReleaseDate({ year: 1976, inCinemas: '1976-06-23T00:00:00Z', digitalRelease: '2026-03-01T00:00:00Z' }), '1976-06-23T00:00:00Z');
  assert.equal(movieReleaseDate({ year: 2026, inCinemas: '2026-09-11T00:00:00Z', digitalRelease: '2026-10-20T00:00:00Z' }), '2026-09-11T00:00:00Z');
});

test("the server says on Telegram that a short break did not start: Stop everything's message reaches the notifier", async () => {
  const db = openDb(':memory:');
  const { app, notifier, quiet } = await buildServer(db, { logger: false });
  const told: unknown[] = [];
  (notifier as unknown as { onShortNotStarted: (p: unknown) => Promise<string> }).onShortNotStarted = async (p) => (told.push(p), 'sent');
  assert.equal(await quiet.tellNotStarted({ code: 'busy', fromWait: true }), 'sent');
  assert.deepEqual(told, [{ code: 'busy', fromWait: true }]);
  await app.close();
  db.close();
});

test("the menu bar icon's question is answered by Core in the settings' language, and offers no report while sending is not set up", async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  await app.inject({ method: 'PATCH', url: '/api/settings', payload: { language: 'en' } });
  const r = await app.inject({ method: 'GET', url: '/api/menubar' });
  assert.equal(r.statusCode, 200);
  const a = r.json() as { level: string; lang: string; line: string; report: string };
  assert.equal(a.lang, 'en');
  assert.equal(a.report, 'off');
  // A fresh install has not finished its setup: the icon says so.
  assert.deepEqual([a.level, a.line], ['look', 'Setup is not finished']);
  await app.close();
  db.close();
});
