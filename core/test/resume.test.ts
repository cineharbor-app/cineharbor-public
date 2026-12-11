import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resumeStep, startResume, type Reading, type ResumeState, type Command } from '../src/tv/resume.ts';

const MIN = 60_000;
const target = 121 * MIN;

/**
 * Plays a scripted TV against the state machine: each second the TV reports (state, time) from the
 * script — a function of the commands it received so far — and the machine answers.
 */
function run(tv: (sec: number, got: Command[][]) => Omit<Reading, 'ratingKey'> | null, seconds = 90, setup?: (s: ResumeState, sec: number) => void) {
  let s = startResume('k', target, 0);
  const got: Command[][] = [];
  const logs: string[] = [];
  for (let sec = 1; sec <= seconds; sec++) {
    setup?.(s, sec);
    const r = tv(sec, got);
    const step = resumeStep(s, r ? { ...r, ratingKey: 'k' } : null, sec * 1000);
    s = step.s;
    got.push(step.commands);
    if (step.log) logs.push(step.log);
  }
  return { s, got, logs, all: got.flat() };
}

test('the TV starts at 0: wait until it really plays, then pause + jump; confirm; play again', () => {
  // Loading 5 s, then plays from 0. Honours a seek 1 s after getting it, starting paused there.
  let seekAt = -1;
  let playAt = -1;
  const r = run((sec, got) => {
    if (seekAt < 0 && got.flat().includes('seek')) seekAt = sec;
    if (seekAt > 0 && playAt < 0 && got.slice(seekAt).flat().includes('play')) playAt = sec;
    if (sec < 5) return { state: 'buffering', time: 0 };
    if (seekAt < 0 || sec <= seekAt) return { state: 'playing', time: (sec - 5) * 1000 };
    if (playAt < 0) return { state: 'paused', time: target };
    return { state: 'playing', time: target + (sec - playAt) * 1000 };
  });
  assert.equal(r.all.filter((c) => c === 'seek').length, 1);
  assert.ok(r.all.includes('pause') && r.all.includes('play'));
  assert.equal(r.s.phase, 'done');
  assert.match(r.logs.join(' '), /continued at 121:00/);
});

test('the TV reports the requested position while loading, then plays from 0: not fooled', () => {
  // Echo: says 121:00 for 6 s while loading (not moving), then plays from the beginning; honours seeks.
  let seekAt = -1;
  const r = run((sec, got) => {
    if (seekAt < 0 && got.flat().includes('seek')) seekAt = sec;
    if (sec <= 6) return { state: 'buffering', time: target };
    if (seekAt < 0 || sec <= seekAt) return { state: 'playing', time: (sec - 7) * 1000 };
    return { state: 'playing', time: target + (sec - seekAt) * 1000 };
  });
  assert.ok(r.all.includes('seek'), 'it must jump: the 121:00 while loading was not real');
  assert.equal(r.s.phase, 'done');
});

test('says it jumped, then falls back to the beginning: jumps again', () => {
  let seeks = 0;
  let lastSeek = -1;
  const r = run((sec, got) => {
    const n = got.flat().filter((c) => c === 'seek').length;
    if (n > seeks) (seeks = n), (lastSeek = sec);
    if (sec < 3) return { state: 'playing', time: sec * 1000 };
    if (seeks === 0) return { state: 'playing', time: sec * 1000 };
    // First jump: shows 121:00 for 2 s, then back to 0:30. Second jump holds.
    if (seeks === 1) return sec - lastSeek <= 2 ? { state: 'paused', time: target } : { state: 'playing', time: 30_000 + (sec - lastSeek) * 1000 };
    return { state: 'playing', time: target + (sec - lastSeek) * 1000 };
  });
  assert.equal(seeks, 2);
  assert.equal(r.s.phase, 'done');
  assert.match(r.logs.join(' '), /jump 2/);
});

test('a TV that honours the start position: no jump at all', () => {
  const r = run((sec) => (sec < 3 ? { state: 'buffering', time: target } : { state: 'playing', time: target + (sec - 3) * 1000 }));
  assert.ok(!r.all.includes('seek'));
  assert.match(r.logs.join(' '), /started at 121/);
});

test('gives up after 5 jumps the TV ignores, and says so with what it saw', () => {
  const r = run((sec) => ({ state: 'playing', time: sec * 1000 }), 120);
  assert.equal(r.all.filter((c) => c === 'seek').length, 5);
  assert.match(r.logs.join(' '), /after 5 jumps.*trace:/);
});

test('the viewer paused meanwhile: it still jumps, but stays paused', () => {
  let seekAt = -1;
  const r = run(
    (sec, got) => {
      if (seekAt < 0 && got.flat().includes('seek')) seekAt = sec;
      if (seekAt < 0) return { state: 'playing', time: sec * 1000 };
      return { state: 'paused', time: target };
    },
    40,
    (s, sec) => {
      if (sec === 2) s.wantPaused = true;
    },
  );
  assert.ok(r.all.includes('seek'));
  assert.ok(!r.all.includes('play'));
  assert.equal(r.s.phase, 'done');
});

test('the viewer jumped somewhere themselves: no more automatic jumps', () => {
  const r = run(
    (sec) => ({ state: 'playing', time: 10 * MIN + sec * 1000 }),
    40,
    (s, sec) => {
      if (sec === 3) s.userJumped = true;
    },
  );
  assert.ok(r.all.filter((c) => c === 'seek').length <= 1);
  assert.equal(r.s.phase, 'done');
});

test('a short saved position (under 30 s): nothing to do', () => {
  const s = startResume('k', 20_000, 0);
  assert.equal(s.phase, 'done');
  assert.deepEqual(resumeStep(s, { state: 'playing', time: 0, ratingKey: 'k' }, 1000).commands, []);
});

test('another title playing on the TV: after 30 s the resume gives up (no endless "jumping to…")', async () => {
  const { startResume, resumeStep, resuming } = await import('../src/tv/resume.ts');
  let s = startResume('X', 40 * 60_000, 0);
  for (const t of [1000, 6000, 20_000]) s = resumeStep(s, { state: 'playing', time: t, ratingKey: 'Y' }, t).s;
  assert.ok(resuming(s));
  const step = resumeStep(s, { state: 'playing', time: 32_000, ratingKey: 'Y' }, 32_000);
  assert.equal(step.s.phase, 'done');
  assert.ok(!resuming(step.s));
});

test('the viewer jumps while paused by the jump: it plays where they jumped, not left paused', async () => {
  const { startResume, resumeStep } = await import('../src/tv/resume.ts');
  let s = startResume('X', 40 * 60_000, 0);
  s = { ...s, phase: 'jumping', pausedByUs: true, userJumped: true };
  const step = resumeStep(s, { state: 'paused', time: 5 * 60_000, ratingKey: 'X' }, 10_000);
  assert.equal(step.s.phase, 'done');
  assert.deepEqual(step.commands, ['play']);
});

test('settled 20 s short of the target and staying there: jumps again instead of staying paused', async () => {
  const { startResume, resumeStep } = await import('../src/tv/resume.ts');
  let s = startResume('X', 40 * 60_000, 0);
  s = { ...s, phase: 'confirming', pausedByUs: true, jumps: 1, phaseAt: 0 };
  const short = { state: 'paused', time: 40 * 60_000 - 20_000, ratingKey: 'X' };
  assert.deepEqual(resumeStep(s, short, 5_000).commands, []);
  const step = resumeStep(s, short, 16_000);
  assert.deepEqual(step.commands, ['pause', 'seek']);
  assert.equal(step.s.jumps, 2);
});
