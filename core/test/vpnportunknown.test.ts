// The VPN's open port, read from inside its container, is "not known" when the read itself failed (a slow or busy
// docker): rule 6, a failed answer says nothing. Home must not warn "No open port" on such a read (the owner, Nov 18:
// the warning showed while the port was open and qBittorrent listened on it).
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-vpnport-'));

function world(forwardedPort: number | null | undefined) {
  const mem = new Map<string, unknown>();
  const settings = { language: 'en', setupComplete: true, vpn: { provider: 'other', otherProvider: 'protonvpn' } };
  return {
    stack: {
      status: async () => ({ phase: 'ready' }),
      vpnStatus: async () => ({ enabled: true, connected: true, country: 'ES', hostVpn: false, forwardedPort }),
      engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }),
      holds: () => [],
    },
    settings: { get: () => settings },
    secrets: { get: () => ({}) },
    state: { get: (k: string) => (mem.get(k) as never) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) },
    host: { said: () => ({ state: 'unsaid' }) },
  } as never;
}

test('a port that could not be read is not called "no open port"; a read with no port still is', async () => {
  const { buildHealth } = await import('../src/system/health.ts');
  const port = async (p: number | null | undefined) => (await buildHealth(world(p), 0)).find((i) => i.id === 'port');
  assert.equal((await port(51140))?.level, 'ok');
  assert.equal((await port(null))?.level, 'warn', 'read, and there is no port: the warning stands');
  assert.equal(await port(undefined), undefined, 'not read: nothing is said of the port');
});
