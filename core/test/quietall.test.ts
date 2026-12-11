import { test } from 'node:test';
import assert from 'node:assert/strict';
import { owing, QuietAll, HOLD, type QuietState } from '../src/system/quietall.ts';

/** Lets everything that can run now run (up to the next thing that really waits). */
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const until = async (ok: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), 'timed out waiting');
};
/** Something slow: stays closed until opened. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

test('stop everything is refused while the library is being copied', async () => {
  const q = new QuietAll({} as never, {} as never, { get: () => null, set: () => {} } as never, () => {}, () => 'move_running');
  await assert.rejects(() => q.start(), /move_running/);
});

/** The library disk came back from a cable swap as "Lib 1" (the Mac mounted it under another name). */
type Named = { root: string; name: string }[];

/**
 * The answer, or a failure after `ms`: a request that is not answered in time fails its test for that reason
 * (this timer keeps the test running meanwhile; the limits under test do not).
 */
function answeredWithin<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

// ---------- A short break (see docs/STATE-MACHINES.md 6.1): stops at once, names a time, reminds ----------

const HOUR = 3_600_000;
/** Ticks until `ok` (a reminder's mark is saved a moment after its send, and the next send waits for it). */
const tickUntil = async (q: QuietAll, ok: () => boolean) => {
  for (const end = Date.now() + 4000; !ok() && Date.now() < end; ) {
    await q.tick();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(ok(), 'timed out ticking');
};
/** On the half hour below, as Core gives every time of a short break. */
const toHalfHour = (ms: number) => Math.floor(ms / 1_800_000) * 1_800_000;
const byOf = (row: { added_on?: number; seeding_time: number }) => toHalfHour(row.added_on! * 1000 + (168 - Math.max(0, 80 - row.seeding_time / 3600) - 12) * HOUR);

// ---------- Second pass (the lead's rulings P1, P3, P4, P5, P9) ----------

/** Ten minutes and a little more ago, as a restart of CineHarbor would find a short break pressed then. */
const pressedAgo = (q: QuietAll, mem: Map<string, unknown>, minutes: number) => {
  const s = q.get();
  mem.set('quiet.all', { ...s, at: Date.now() - minutes * 60_000, phaseAt: Date.now() - minutes * 60_000, short: { ...s.short!, at: Date.now() - minutes * 60_000 } });
};

/** Merges fields into the stored state of Stop everything, as a restart would find it. */
function set(mem: Map<string, unknown>, more: Record<string, unknown>) {
  mem.set('quiet.all', { ...(mem.get('quiet.all') as object), ...more });
}
