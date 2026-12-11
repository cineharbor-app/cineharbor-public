import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HttpError } from '../src/engines/http.ts';
import { plainWizdomName, plainNameText, wizdomLine, WIZDOM_KEY, WIZDOM_FILE, type WizdomRecord } from '../src/engines/wizdomname.ts';

/** The engine's own file, as far as it matters here (made up around the one real line). */
const ORIGINAL = [
  'from subliminal import __short_version__',
  'class ExampleProvider(Provider):',
  '    def initialize(self):',
  '        self.session = Session()',
  "        self.session.headers['User-Agent'] = 'Subliminal/{}'.format(__short_version__)",
  '',
  '    def terminate(self):',
  '        self.session.close()',
  '',
].join('\n');
const PLAIN = ORIGINAL.replace("'Subliminal/{}'.format(__short_version__)", "'Bazarr'");

/** One file in a tar stream, as `docker cp <container>:<file> -` writes it. */
function tarOf(text: string): string {
  const head = Buffer.alloc(512);
  head.write('wizdom.py', 0, 'latin1');
  head.write(text.length.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  head.write('0', 156, 'latin1');
  head.write('ustar', 257, 'latin1');
  return head.toString('latin1') + text + '\0'.repeat((512 - (text.length % 512)) % 512) + '\0'.repeat(1024);
}

/** A fake container (its id, the one file), docker for it, and a fake engine API that restarts. */
function world(o: { file?: string | null; id?: string } = {}) {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const w = {
    id: o.id ?? 'c1',
    file: o.file === undefined ? ORIGINAL : o.file,
    calls: [] as string[],
    failCp: null as string | null,
    restarts: 0,
    startTime: 1000,
    restartAnswer: 'cut' as 'cut' | 'ok' | 'refused',
    watching: null as string | null,
    clock: 2_000_000_000_000,
    logs: [] as string[],
    mem,
  };
  const docker = async (args: string[]) => {
    w.calls.push(args[0] === 'cp' ? (args[1].includes(':') ? 'cp read' : 'cp write') : args[0]);
    if (args[0] === 'inspect') return `${w.id}\n`;
    if (args[0] === 'cp') {
      if (w.failCp) throw new Error(w.failCp);
      if (args[1].includes(':')) {
        if (w.file === null) throw new Error(`docker cp failed (1): Error response from daemon: Could not find the file ${WIZDOM_FILE} in container cineharbor-bazarr`);
        return tarOf(w.file);
      }
      assert.equal(args[2], `cineharbor-bazarr:${WIZDOM_FILE}`);
      w.file = fs.readFileSync(args[1], 'utf8');
      return '';
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  const bazarr = () => ({
    status: async () => ({ data: { bazarr_version: '1.6.2', start_time: w.startTime } }),
    post: async (p: string, form: Record<string, unknown>) => {
      assert.equal(p, '/system');
      assert.deepEqual(form, { action: 'restart' });
      if (w.restartAnswer === 'refused') throw new HttpError(404, 'Not Found', 'http://127.0.0.1/api/system');
      w.restarts++;
      w.startTime = w.clock / 1000 + 5;
      if (w.restartAnswer === 'cut') throw new TypeError('fetch failed');
      return undefined;
    },
  });
  const deps = {
    docker,
    bazarr: bazarr as never,
    state,
    mayRestart: () => w.watching,
    log: (m: string) => void w.logs.push(m),
    now: () => w.clock,
    pollMs: 1,
    restartWaitMs: 50,
  };
  return { w, deps, rec: () => state.get<WizdomRecord>(WIZDOM_KEY) };
}

test("Wizdom's name: the one Subliminal line is written with a plain name, the engine restarted, and that is recorded", async () => {
  const { w, deps, rec } = world();
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'changed');
  assert.equal(w.file, PLAIN);
  assert.ok(!/subliminal/i.test(w.file!.split('\n').find((l) => l.includes('User-Agent'))!));
  assert.equal(w.restarts, 1);
  assert.equal(rec()?.container, 'c1');
  assert.equal(rec()?.changedAt, w.clock);
  assert.deepEqual(w.calls, ['inspect', 'cp read', 'cp write', 'cp read']);
  assert.match(wizdomLine(rec())!, /^Wizdom: name changed at \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
});

test('the same container is not read again: once per container life', async () => {
  const { w, deps } = world();
  await plainWizdomName(deps);
  w.calls = [];
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'changed');
  assert.deepEqual(w.calls, ['inspect']);
  assert.equal(w.restarts, 1);
});

test('a new container (an image update) brings the old file back: it is changed again at the next start', async () => {
  const { w, deps, rec } = world();
  await plainWizdomName(deps);
  w.id = 'c2';
  w.file = ORIGINAL;
  w.clock += 3_600_000;
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'changed');
  assert.equal(w.file, PLAIN);
  assert.equal(w.restarts, 2);
  assert.equal(rec()?.container, 'c2');
});

test('a file that already gives a plain name is left alone, and the engine is not restarted', async () => {
  const { w, deps } = world({ file: PLAIN });
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'already');
  assert.deepEqual(w.calls, ['inspect', 'cp read']);
  assert.equal(w.restarts, 0);
});

test('no such line, or the line twice, or the name in another form: nothing is written, "line not found" is said, never more', async () => {
  for (const file of [
    ORIGINAL.replace(/^.*User-Agent.*$/m, "        self.session.headers['User-Agent'] = 'SomethingElse/3'"),
    ORIGINAL + ORIGINAL,
    ORIGINAL.replace("'Subliminal/{}'.format(__short_version__)", "'Subliminal/%s' % __short_version__"),
  ]) {
    const { w, deps, rec } = world({ file });
    const r = await plainWizdomName(deps);
    assert.equal(r?.outcome, 'line not found');
    assert.equal(w.file, file);
    assert.equal(w.restarts, 0);
    assert.ok(!w.calls.includes('cp write'));
    assert.match(wizdomLine(rec())!, /the line was not found/);
  }
});

test('the file not at its place: "file not found" is recorded and nothing else is done', async () => {
  const { w, deps } = world({ file: null });
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'file not found');
  assert.equal(w.restarts, 0);
});

test('a failed copy is recorded and tried again only at the next start, with no loop of its own', async () => {
  const { w, deps, rec } = world();
  w.failCp = 'docker cp failed (1): Error response from daemon: the engines host is busy';
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'failed');
  assert.match(rec()!.why!, /could not be read/);
  assert.deepEqual(w.calls, ['inspect', 'cp read']);
  // The self-heal round does nothing for a failure: only a start tries again.
  assert.equal(await plainWizdomName(deps, { restartOnly: true }), null);
  assert.deepEqual(w.calls, ['inspect', 'cp read']);
  w.failCp = null;
  assert.equal((await plainWizdomName(deps))?.outcome, 'changed');
  assert.match(wizdomLine({ ...rec()!, outcome: 'failed', why: 'x' })!, /tried again at the next start/);
});

test('the engine refusing the restart is recorded as a failure, and the next start restarts it without writing again', async () => {
  const { w, deps } = world();
  w.restartAnswer = 'refused';
  assert.equal((await plainWizdomName(deps))?.outcome, 'failed');
  assert.equal(w.file, PLAIN);
  w.restartAnswer = 'ok';
  w.calls = [];
  w.clock += 1000;
  // The file now gives the plain name, but the engine still runs the old code: the restart is made, nothing written.
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'changed');
  assert.equal(w.restarts, 1);
  assert.deepEqual(w.calls, ['inspect', 'cp read']);
});

test('while somebody watches, the file is changed but the restart waits; the self-heal round makes it once it may', async () => {
  const { w, deps, rec } = world();
  w.watching = 'somebody is watching';
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'restart owed');
  assert.equal(w.file, PLAIN);
  assert.equal(w.restarts, 0);
  assert.match(wizdomLine(rec())!, /not restarted yet \(the restart waits: somebody is watching/);
  w.calls = [];
  w.clock += 60_000;
  assert.equal((await plainWizdomName(deps, { restartOnly: true }))?.outcome, 'restart owed');
  assert.deepEqual(w.calls, ['inspect']);
  w.watching = null;
  assert.equal((await plainWizdomName(deps, { restartOnly: true }))?.outcome, 'changed');
  assert.equal(w.restarts, 1);
  assert.ok(!w.calls.includes('cp write'));
});

test('an engine that started again after the change (a stop for a library copy) already has the name: no restart', async () => {
  const { w, deps } = world();
  w.watching = 'the engines are held';
  await plainWizdomName(deps);
  w.startTime = w.clock / 1000 + 30; // started again by itself after the write
  w.watching = null;
  const r = await plainWizdomName(deps, { restartOnly: true });
  assert.equal(r?.outcome, 'changed');
  assert.equal(w.restarts, 0);
});

test('a restart owed by a container that is gone is not made: the new container is read from the start at the next start', async () => {
  const { w, deps } = world();
  w.watching = 'somebody is watching';
  await plainWizdomName(deps);
  w.id = 'c2';
  w.watching = null;
  assert.equal(await plainWizdomName(deps, { restartOnly: true }), null);
  assert.equal(w.restarts, 0);
});

test('an engine that does not come back from its restart in time is a failure, not a wait for ever', async () => {
  const { w, deps } = world();
  const b = deps.bazarr as unknown as () => { status: () => Promise<unknown>; post: (p: string, f: Record<string, unknown>) => Promise<unknown> };
  deps.bazarr = (() => {
    const real = b();
    let asked = 0;
    return { status: async () => (asked++ === 0 ? real.status() : Promise.reject(new TypeError('fetch failed'))), post: real.post };
  }) as never;
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'failed');
  assert.match(r!.why!, /did not come back/);
  assert.equal(w.restarts, 1);
});

test('the text check: only the exact line, indented as it was', () => {
  const p = plainNameText(ORIGINAL);
  assert.ok('text' in p && p.text === PLAIN);
  assert.deepEqual(plainNameText(PLAIN), { already: true });
});

test('State now says Wizdom’s name on the Subtitle sites line, and "line not found" or a failure is never a "!!"', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const line = (wizdomName: WizdomRecord | null) => stateNow({ now: Date.now(), get: () => null, holds: [], engines: { phase: 'ready' }, subtitleSites: [], wizdomName }).find((l) => l.machine === 'Subtitle sites')!;
  const at = Date.UTC(2026, 10, 27, 20, 5);
  assert.match(line({ container: 'c1', outcome: 'changed', at, changedAt: at }).detail!, /Wizdom: name changed at 2026-11-27 20:05 UTC/);
  for (const outcome of ['line not found', 'failed', 'file not found', 'restart owed'] as const) {
    const l = line({ container: 'c1', outcome, at, why: 'made-up reason' });
    assert.deepEqual(l.broken ?? [], []);
    assert.match(l.detail!, /Wizdom: /);
  }
  assert.doesNotMatch(line(null).detail!, /Wizdom/);
});

test('a Core restart cut between the write and its record still ends in the engine restarted, not "already"', async () => {
  const { w, deps } = world();
  // The write happens, then Core stops before anything more is saved: the record is the one saved before the write.
  const real = deps.docker;
  let cut = false;
  deps.docker = (async (args: string[]) => {
    const out = await real(args);
    if (args[0] === 'cp' && !args[1].includes(':')) {
      cut = true;
      throw new Error('Core stopped');
    }
    return out;
  }) as never;
  await plainWizdomName(deps);
  assert.ok(cut);
  assert.equal(w.file, PLAIN);
  deps.docker = real as never;
  const r = await plainWizdomName(deps);
  assert.equal(r?.outcome, 'changed');
  assert.equal(w.restarts, 1);
});
