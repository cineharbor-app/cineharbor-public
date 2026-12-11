// The Mac's application firewall, read as a normal user (never changed): on or off, block-all, stealth, and whether
// Core's own program may take incoming connections. A missing tool (Linux), a failed or slow read: "not known".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeFirewall, FirewallReader, type Runner } from '../src/system/firewall.ts';

const PROG = '/opt/made-up/bin/node';
/** A stand-in socketfilterfw: its answers by flag, as macOS words them; counts the runs. */
function fake(answers: Record<string, string | Error>, delayMs = 0): Runner & { runs: string[][] } {
  const runs: string[][] = [];
  const run = (async (file: string, args: string[]) => {
    runs.push([file, ...args]);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const a = answers[args[0]];
    if (a instanceof Error || a === undefined) throw a ?? new Error('no such flag');
    return a;
  }) as unknown as Runner & { runs: string[][] };
  run.runs = runs;
  return run;
}

test('a firewall that is on and does not list Core\'s program is read as such, from four questions that need no admin rights', async () => {
  const run = fake({
    '--getglobalstate': 'Firewall is enabled. (State = 1)\n',
    '--getblockall': 'Firewall has block all state set to disabled.\n',
    '--getstealthmode': 'Firewall stealth mode is off\n',
    '--getappblocked': 'The application is not part of the firewall\n',
  });
  const r = new FirewallReader(run, PROG, () => 1000);
  const fw = await r.read();
  assert.deepEqual(fw, { known: true, on: true, blockAll: false, stealth: false, core: 'not_listed' });
  assert.deepEqual(run.runs.map((x) => x[1]), ['--getglobalstate', '--getblockall', '--getstealthmode', '--getappblocked']);
  assert.equal(run.runs[0][0], '/usr/libexec/ApplicationFirewall/socketfilterfw');
  assert.equal(run.runs[3][2], PROG);
  assert.ok(!run.runs.some((x) => x.some((a) => /--set|--add|--unblock|--block/.test(a))), 'nothing is ever changed');
  // In words, Core's program is never named by its path.
  const said = describeFirewall(fw);
  assert.equal(said, "the Mac's firewall: on; block-all off; stealth off; Core's program: not listed");
  assert.ok(!said.includes(PROG));
});

test('the other words macOS uses: off, block-all on, a program allowed or blocked', async () => {
  const read = async (a: Record<string, string>) => new FirewallReader(fake(a), PROG, () => 0).read();
  assert.deepEqual(await read({ '--getglobalstate': 'Firewall is disabled. (State = 0)', '--getblockall': 'Block all DISABLED!', '--getstealthmode': 'Stealth mode disabled', '--getappblocked': `The application ${PROG} is permitted to receive incoming connections` }), { known: true, on: false, blockAll: false, stealth: false, core: 'allowed' });
  assert.deepEqual(await read({ '--getglobalstate': 'Firewall is blocking all non-essential incoming connections. (State = 2)', '--getblockall': 'Block all ENABLED!', '--getstealthmode': 'Stealth mode enabled', '--getappblocked': `The application ${PROG} is blocked from receiving incoming connections` }), { known: true, on: true, blockAll: true, stealth: true, core: 'blocked' });
  assert.deepEqual(await read({ '--getglobalstate': 'Firewall is enabled. (State = 1)', '--getblockall': 'Firewall has block all state set to enabled.', '--getstealthmode': 'Firewall stealth mode is on', '--getappblocked': 'The application is not blocked' }), { known: true, on: true, blockAll: true, stealth: true, core: 'allowed' });
});

test('no tool (Linux), a failed read or one that does not end in time is "not known", never "off"', async () => {
  const none = await new FirewallReader(fake({}), PROG, () => 0).read();
  assert.deepEqual(none, { known: false, on: null, blockAll: null, stealth: null, core: null });
  assert.equal(describeFirewall(none), "the Mac's firewall: not known");
  // The state read, but not the program's line: the rest is said, the program as not known.
  const part = await new FirewallReader(fake({ '--getglobalstate': 'Firewall is enabled. (State = 1)', '--getappblocked': new Error('exit 1') }), PROG, () => 0).read();
  assert.deepEqual(part, { known: true, on: true, blockAll: null, stealth: null, core: null });
  const slow = new FirewallReader(fake({ '--getglobalstate': 'Firewall is disabled. (State = 0)' }, 200), PROG, () => 0, 50);
  assert.deepEqual(await slow.read(), { known: false, on: null, blockAll: null, stealth: null, core: null });
});

test('the firewall is read once a minute at most, and two askers at once share one read', async () => {
  let now = 0;
  const run = fake({ '--getglobalstate': 'Firewall is disabled. (State = 0)', '--getblockall': 'Block all DISABLED!', '--getstealthmode': 'Stealth mode disabled', '--getappblocked': 'The application is not part of the firewall' });
  const r = new FirewallReader(run, PROG, () => now);
  await Promise.all([r.read(), r.read()]);
  assert.equal(run.runs.length, 4);
  now += 59_000;
  await r.read();
  assert.equal(run.runs.length, 4);
  now += 2_000;
  await r.read();
  assert.equal(run.runs.length, 8);
});
