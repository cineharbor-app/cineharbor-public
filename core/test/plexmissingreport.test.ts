// The whole report with Plex not answering: the section of Plex's files that are not on the disk says it failed, and
// the report goes on (the English sound's section and the ones after it are there). Plex is asked on a port where
// nothing listens; every engine call fails at once.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CINEHARBOR_PLEX_URL = 'http://127.0.0.1:9';

test('a Plex that does not answer fails only its own section of the report; the report goes on', async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: '/Volumes/Made Up Disk/CineHarbor' } as never);
  const secrets = new SecretsStore(db);
  secrets.set({ plexToken: 'made-up-token', plexClientId: 'made-up-client' });
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings,
    secrets,
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '',
  });
  const section = text.split('==================== Plex files not on the disk (counts only) ====================')[1]?.split('====================')[0] ?? '';
  // Said by the kind of failure only, and inside the usual limit of a section (no limit of its own).
  assert.match(section, /^Plex did not answer \(no answer\)$/m, section);
  assert.doesNotMatch(section, /127\.0\.0\.1|library|section_timeout/, section);
  assert.match(text, /==================== English sound[^\n]*====================\nSetting: on\n/);
  assert.match(text, /==================== Viewing mode ====================/);
  assert.doesNotMatch(text, /made-up-token/);
  db.close();
});

test("the report's English sound section says when no Plex is connected", async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings: new SettingsStore(db),
    secrets: new SecretsStore(db),
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '',
  });
  assert.match(text, /==================== English sound[^\n]*====================\nSetting: on \(Plex is not connected: nothing is looked at\)\n/);
  assert.match(text, /==================== Plex files not on the disk \(counts only\) ====================\n\(Plex not connected\)/);
  db.close();
});
