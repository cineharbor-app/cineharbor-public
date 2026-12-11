import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncUploadCap, MOVE_UPLOAD_CAP } from '../src/system/movecap.ts';

test('upload cap during a library copy: previous limit remembered and put back', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const prefs: Record<string, unknown> = { up_limit: 0 };
  const q = { preferences: async () => ({ ...prefs }), setPreferences: async (p: Record<string, unknown>) => void Object.assign(prefs, p) };
  assert.equal(await syncUploadCap(q as never, state as never, true, () => {}), 'capped');
  assert.equal(prefs.up_limit, MOVE_UPLOAD_CAP);
  assert.equal(await syncUploadCap(q as never, state as never, true, () => {}), null);
  prefs.up_limit = 0; // something reset it (an engine restart): capped again, the original still remembered
  assert.equal(await syncUploadCap(q as never, state as never, true, () => {}), 'capped');
  assert.equal(await syncUploadCap(q as never, state as never, false, () => {}), 'restored');
  assert.equal(prefs.up_limit, 0);
  assert.equal(await syncUploadCap(q as never, state as never, false, () => {}), null);
});

test('Bazarr stopped during a library copy, started again after (and stopped again if an engine restart started it)', async () => {
  const { syncBazarrPause } = await import('../src/system/movecap.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let running = true;
  const calls: string[] = [];
  const docker = async (a: string[]) => {
    if (a[0] === 'inspect') return running ? 'true\n' : 'false\n';
    calls.push(a[0]);
    running = a[0] === 'start';
    return '';
  };
  assert.equal(await syncBazarrPause(docker, state as never, true, () => {}), 'stopped');
  assert.equal(await syncBazarrPause(docker, state as never, true, () => {}), null);
  running = true; // an engine restart started it
  assert.equal(await syncBazarrPause(docker, state as never, true, () => {}), 'stopped');
  assert.equal(await syncBazarrPause(docker, state as never, false, () => {}), 'started');
  assert.equal(running, true);
  assert.equal(await syncBazarrPause(docker, state as never, false, () => {}), null);
  assert.deepEqual(calls, ['stop', 'stop', 'start']);
});

test('after the copy, a failed start of Bazarr keeps the "stopped for the copy" mark, so the next round tries again', async () => {
  const { syncBazarrPause } = await import('../src/system/movecap.ts');
  const mem = new Map<string, unknown>([['migrate.bazarrStopped', true]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const logs: string[] = [];
  let dockerUp = false; // OrbStack still waking up
  const docker = async (a: string[]) => {
    if (a[0] === 'inspect') return 'false\n';
    if (!dockerUp) throw new Error('Cannot connect to the Docker daemon');
    return '';
  };
  assert.equal(await syncBazarrPause(docker, state as never, false, (m) => logs.push(m)), null);
  assert.equal(mem.get('migrate.bazarrStopped'), true);
  assert.equal(logs.length, 0);
  dockerUp = true;
  assert.equal(await syncBazarrPause(docker, state as never, false, (m) => logs.push(m)), 'started');
  assert.equal(mem.get('migrate.bazarrStopped'), null);
  assert.equal(logs.length, 1);
});

// Downloads during a whole-disk copy (Nov 24, 07-09 UTC): torrents writing to the copy's source disk cut the copy from
// about 260 GB an hour to 7-36, its read wait went from 1.3 to 27 ms. The copy's round caps downloads too.
const store = (init: [string, unknown][] = []) => {
  const mem = new Map<string, unknown>(init);
  return { mem, state: { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, v)) } };
};

test('downloads are capped while the library is copied, and the limit the owner had comes back after, also across a restart of Core', async () => {
  const { syncDownloadCap, MOVE_DOWNLOAD_CAP } = await import('../src/system/movecap.ts');
  const { mem, state } = store();
  const prefs: Record<string, unknown> = { dl_limit: 0, up_limit: 0 };
  const writes: Record<string, unknown>[] = [];
  const q = { preferences: async () => ({ ...prefs }), setPreferences: async (p: Record<string, unknown>) => void (writes.push(p), Object.assign(prefs, p)) };
  assert.equal(await syncDownloadCap(q as never, state as never, true, () => {}), 'capped');
  assert.equal(prefs.dl_limit, MOVE_DOWNLOAD_CAP);
  assert.deepEqual(writes, [{ dl_limit: MOVE_DOWNLOAD_CAP }], 'only the download limit is written: the upload limit is the upload cap\'s');
  assert.deepEqual((mem.get('migrate.downloadCap') as { prev: number }).prev, 0);
  assert.equal(await syncDownloadCap(q as never, state as never, true, () => {}), null, 'already capped: nothing written');
  prefs.dl_limit = 0; // an engine restart lost it: capped again, the owner's value still the one saved first
  assert.equal(await syncDownloadCap(q as never, state as never, true, () => {}), 'capped');
  assert.equal((mem.get('migrate.downloadCap') as { prev: number }).prev, 0);
  // A restart of Core: the record is all that is left, and the end of the copy puts the owner's value back.
  assert.equal(await syncDownloadCap(q as never, state as never, false, () => {}), 'restored');
  assert.equal(prefs.dl_limit, 0);
  assert.equal(mem.has('migrate.downloadCap'), false);
  assert.equal(await syncDownloadCap(q as never, state as never, false, () => {}), null);
});

test('an owner\'s download limit already below the copy\'s cap is kept as it is, and is his again after', async () => {
  const { syncDownloadCap } = await import('../src/system/movecap.ts');
  const { mem, state } = store();
  const prefs: Record<string, unknown> = { dl_limit: 1024 * 1024 };
  const writes: Record<string, unknown>[] = [];
  const q = { preferences: async () => ({ ...prefs }), setPreferences: async (p: Record<string, unknown>) => void (writes.push(p), Object.assign(prefs, p)) };
  await syncDownloadCap(q as never, state as never, true, () => {});
  assert.equal(prefs.dl_limit, 1024 * 1024, 'never looser than his own');
  assert.equal((mem.get('migrate.downloadCap') as { prev: number }).prev, 1024 * 1024);
  await syncDownloadCap(q as never, state as never, false, () => {});
  assert.equal(prefs.dl_limit, 1024 * 1024);
});

test('a qBittorrent answer with no download limit in it saves nothing and writes nothing (an engine that did not answer told nothing)', async () => {
  const { syncDownloadCap } = await import('../src/system/movecap.ts');
  const { mem, state } = store();
  const writes: unknown[] = [];
  const q = { preferences: async () => ({}), setPreferences: async (p: unknown) => void writes.push(p) };
  await assert.rejects(syncDownloadCap(q as never, state as never, true, () => {}));
  assert.equal(mem.has('migrate.downloadCap'), false, 'a missing value is not saved as "no limit"');
  assert.deepEqual(writes, []);
});

test('the owner\'s value is saved before the first write: a write cut off by a restart is still put back after the copy', async () => {
  const { syncDownloadCap, MOVE_DOWNLOAD_CAP } = await import('../src/system/movecap.ts');
  const { mem, state } = store();
  const prefs: Record<string, unknown> = { dl_limit: 7 * 1024 * 1024 };
  let fail = true;
  const q = {
    preferences: async () => ({ ...prefs }),
    setPreferences: async (p: Record<string, unknown>) => {
      Object.assign(prefs, p); // qBittorrent made the change…
      if (fail) throw new Error('timeout'); // …and its answer never came
    },
  };
  await assert.rejects(syncDownloadCap(q as never, state as never, true, () => {}));
  assert.equal((mem.get('migrate.downloadCap') as { prev: number }).prev, 7 * 1024 * 1024);
  fail = false;
  assert.equal(await syncDownloadCap(q as never, state as never, true, () => {}), null, 'the cap is in force; the saved value is not overwritten by it');
  assert.equal((mem.get('migrate.downloadCap') as { prev: number }).prev, 7 * 1024 * 1024);
  assert.equal(prefs.dl_limit, MOVE_DOWNLOAD_CAP);
  await syncDownloadCap(q as never, state as never, false, () => {});
  assert.equal(prefs.dl_limit, 7 * 1024 * 1024);
});

test('the copy\'s download cap reaches qBittorrent as its own setting name (the real client, against a stand-in qBittorrent)', async () => {
  const http = await import('node:http');
  const { QbitClient } = await import('../src/engines/qbittorrent.ts');
  const { syncDownloadCap, MOVE_DOWNLOAD_CAP } = await import('../src/system/movecap.ts');
  const got: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/v2/app/preferences') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ dl_limit: 0, up_limit: 0 }));
      } else {
        got.push(`${req.url} ${decodeURIComponent(body.replace(/\+/g, ' '))}`);
        res.end('Ok.');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = (server.address() as { port: number }).port;
    const { state } = store();
    await syncDownloadCap(new QbitClient(`http://127.0.0.1:${port}`), state as never, true, () => {});
    assert.deepEqual(got, [`/api/v2/app/setPreferences json={"dl_limit":${MOVE_DOWNLOAD_CAP}}`]);
  } finally {
    server.close();
  }
});

test('the copy card is told the limits the copy holds downloads and uploads to, only while they are in force', async () => {
  await import('./nodocker.ts');
  const Fastify = (await import('fastify')).default;
  const { migrateRoutes } = await import('../src/routes/migrate.ts');
  const { MOVE_DOWNLOAD_CAP, MOVE_UPLOAD_CAP } = await import('../src/system/movecap.ts');
  const { mem, state } = store();
  let phase = 'copying';
  const app = Fastify();
  await app.register(migrateRoutes, { migration: { status: async () => ({ phase }) } as never, shrink: {} as never, state: state as never });
  const limits = async () => ((await app.inject({ method: 'GET', url: '/api/library-move' })).json() as { limits?: unknown }).limits;
  assert.equal(await limits(), null, 'nothing capped yet');
  mem.set('migrate.downloadCap', { prev: 0, at: 1 });
  mem.set('migrate.uploadCap', { prev: 0 });
  assert.deepEqual(await limits(), { down: MOVE_DOWNLOAD_CAP, up: MOVE_UPLOAD_CAP });
  // The owner's own download limit was lower: that one is in force, and that is what the card says.
  mem.set('migrate.downloadCap', { prev: 1048576, at: 1 });
  assert.deepEqual(await limits(), { down: 1048576, up: MOVE_UPLOAD_CAP });
  phase = 'copied';
  assert.equal(await limits(), null, 'the copy is over: its round gives the limits back within two minutes');
  await app.close();
});
