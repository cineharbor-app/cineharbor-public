import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STALE_KEY, STALE_LATE_MS, LOOK_EVERY_MS, FOLDER_WAIT_MS, PLAY_LIMIT_MS, StaleSubs, itemSubs, sameLanguageSubs, staleLine, staleSection, type StalePlex, type StaleRecord, type SubInfo } from '../src/plex/stalesubs.ts';

const DAY = 86_400_000;
const sub = (id: number, lang: SubInfo['lang'], o: Partial<SubInfo> = {}): SubInfo => ({ id, lang, code: lang === 'he' ? 'he' : lang === 'en' ? 'en' : null, forced: false, hi: false, sidecar: true, plain: true, ...o });

/**
 * A made-up Plex with one film (key 10, part 900): 60 English inside the file, 67 the Hebrew file beside it (the
 * owner's choice), 70 an English file beside it. A file renamed since Plex's last read of the title answers 404 and
 * stays listed until the title is read again; then it leaves the list (its choice with it) and the file it became
 * comes in under a new id.
 */
function world() {
  const mem = new Map<string, unknown>();
  const w = {
    now: 1_000_000_000,
    subs: new Map<string, SubInfo[]>([['10', [sub(60, 'en', { sidecar: false }), sub(67, 'he'), sub(70, 'en')]]]),
    part: new Map<string, number>([['10', 900]]),
    selected: new Map<string, number | null>([['10', 67]]),
    gone: new Set<number>(),
    renamed: new Map<number, SubInfo>(),
    /** How many polls Plex takes to read the title again (0: at once). */
    readTakes: 0,
    pendingRefresh: [] as { rk: string; polls: number }[],
    refreshes: [] as string[],
    puts: [] as string[],
    watching: false as boolean | null,
    down: false,
    servedDown: false,
    recent: ['10'] as string[],
    folders: new Map<string, string[]>(),
    logs: [] as string[],
    /** The record as it was when Plex was asked to read a title again (rule 1: saved before). */
    savedAtRefresh: [] as (StaleRecord | null)[],
    beforeSelect: null as null | (() => void),
  };
  const apply = (rk: string) => {
    const list = w.subs.get(rk) ?? [];
    const out: SubInfo[] = [];
    for (const s of list) {
      if (!w.gone.has(s.id)) out.push(s);
      else {
        if (w.selected.get(rk) === s.id) w.selected.set(rk, null);
        const to = w.renamed.get(s.id);
        if (to) out.push(to);
      }
    }
    w.subs.set(rk, out);
  };
  const tickPlex = () => {
    for (const p of [...w.pendingRefresh]) {
      if (p.polls-- <= 0) {
        apply(p.rk);
        w.pendingRefresh.splice(w.pendingRefresh.indexOf(p), 1);
      }
    }
  };
  const plex: StalePlex = {
    read: async (rk) => {
      tickPlex();
      if (w.down) throw new Error('Plex did not answer');
      if (!w.part.has(rk)) return null;
      return { part: w.part.get(rk)!, selected: w.selected.get(rk) ?? null, subs: [...(w.subs.get(rk) ?? [])] };
    },
    served: async (id) => {
      if (w.down || w.servedDown) throw new Error('Plex did not answer');
      return !w.gone.has(id);
    },
    refresh: async (rk) => {
      if (w.down) throw new Error('Plex did not answer');
      w.savedAtRefresh.push(structuredClone((mem.get(STALE_KEY) as StaleRecord) ?? null));
      w.refreshes.push(rk);
      if (w.readTakes < 0) return; // a Plex that never reads it again
      w.pendingRefresh.push({ rk, polls: w.readTakes });
      if (w.readTakes === 0) tickPlex();
    },
    select: async (part, id) => {
      w.beforeSelect?.();
      if (w.down) throw new Error('Plex did not answer');
      w.puts.push(`${part}:${id}`);
      for (const [rk, p] of w.part) if (p === part) w.selected.set(rk, id === 0 ? null : id);
    },
    watching: async () => w.watching,
    recent: async () => w.recent,
    inFolders: async (folders) => new Map(folders.map((f) => [f, w.folders.get(f) ?? []])),
  };
  const s = new StaleSubs({
    get: <T,>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null),
    set: (k, v) => void mem.set(k, structuredClone(v)),
    plex: () => plex,
    now: () => w.now,
    sleep: async (ms) => void (w.now += ms),
    log: (m) => w.logs.push(m),
  });
  return { w, s, mem, rec: () => mem.get(STALE_KEY) as StaleRecord };
}

test("a play finds the owner's subtitle file gone (6 Dec 2026): saved first, Plex reads the title again, and the Hebrew file it became is chosen before the play", async () => {
  const { w, s, rec } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  w.readTakes = 2;
  const got = await s.beforePlay('10');
  assert.equal(got, 'fixed');
  assert.deepEqual(w.refreshes, ['10'], 'the title read again (a scan of its folder keeps the dead stream)');
  assert.equal(w.savedAtRefresh[0]?.open[0]?.dead, 67, 'the dead choice saved before Plex was asked (rule 1)');
  assert.deepEqual(w.puts, ['900:68']);
  assert.equal(w.selected.get('10'), 68);
  assert.deepEqual(rec().open, []);
  assert.equal(rec().found, 1);
  assert.equal(rec().fixed, 1);
  // A file that is there: nothing asked, nothing changed.
  const two = world();
  assert.equal(await two.s.beforePlay('10'), 'fine');
  assert.deepEqual(two.w.refreshes, []);
  assert.deepEqual(two.w.puts, []);
});

test("the same language is chosen: the same forced and hearing-impaired flags first, then a file beside the video, then the plain one; none of that language, nothing is chosen", async () => {
  const dead = { id: 1, lang: 'he' as const, code: 'he', forced: false, hi: false };
  const order = sameLanguageSubs(dead, [sub(2, 'he', { forced: true }), sub(3, 'he', { sidecar: false }), sub(4, 'he', { plain: false }), sub(5, 'en'), sub(6, 'he'), sub(1, 'he')]);
  assert.deepEqual(order.map((x) => x.id), [6, 4, 3, 2]);
  assert.deepEqual(sameLanguageSubs({ ...dead, hi: true }, [sub(2, 'he'), sub(3, 'he', { hi: true })]).map((x) => x.id), [3, 2]);
  // Two other languages are told apart by their code; a language not known is never matched.
  assert.deepEqual(sameLanguageSubs({ id: 1, lang: 'other', code: 'fr', forced: false, hi: false }, [sub(2, 'other', { code: 'es' }), sub(3, 'other', { code: 'fr' })]).map((x) => x.id), [3]);
  assert.deepEqual(sameLanguageSubs({ id: 1, lang: 'unknown', code: null, forced: false, hi: false }, [sub(2, 'unknown')]), []);
  // Nothing of that language after Plex's new read: nothing chosen, never the dead stream.
  const { w, s, rec } = world();
  w.gone.add(67);
  assert.equal(await s.beforePlay('10'), 'cleared');
  assert.deepEqual(w.puts, []);
  assert.equal(w.selected.get('10'), null);
  assert.equal(rec().fixed, 1);
  // A Hebrew file whose own file is gone too is not taken.
  const two = world();
  two.w.subs.get('10')!.push(sub(69, 'he'));
  two.w.gone.add(67);
  two.w.gone.add(69);
  two.w.readTakes = -1;
  two.w.subs.get('10')!.push(sub(71, 'he', { sidecar: false }));
  assert.equal(await two.s.beforePlay('10'), 'fixed');
  assert.deepEqual(two.w.puts, ['900:71'], 'the Hebrew track inside the file, not the other gone file');
});

test("a Plex slow to read the title again: the play goes on after its limit; the round finishes it later, with no second ask before its time", async () => {
  const { w, s, rec } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  w.readTakes = -1;
  const t0 = w.now;
  assert.equal(await s.beforePlay('10'), 'played_without');
  assert.ok(w.now - t0 <= PLAY_LIMIT_MS, 'the play waited its limit at most');
  assert.ok(w.logs.some((l) => /Plex had not read the title again after \d+ s/.test(l)));
  assert.equal(rec().open.length, 1, 'kept for the round');
  // As after a restart: a new machine on the same store. Plex has read the title by now.
  w.readTakes = 0;
  w.pendingRefresh.push({ rk: '10', polls: 0 });
  w.now += 60_000;
  await s.tick();
  assert.deepEqual(w.refreshes, ['10'], 'not asked again before its time (15 minutes)');
  assert.equal(w.selected.get('10'), 68);
  assert.deepEqual(rec().open, []);
});

test("a choice the owner made since, a title that plays, or a Plex that does not answer: nothing is changed", async () => {
  // Chosen since (another stream), while Plex was reading the title again.
  const { w, s, rec } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  w.beforeSelect = () => assert.fail('nothing selected over the owner');
  w.readTakes = 1;
  const p = s.mend('10', { by: 'look', limitMs: 60_000 });
  w.selected.set('10', 70);
  assert.equal(await p, 'left');
  assert.equal(w.selected.get('10'), 70);
  assert.deepEqual(rec().open, []);
  // Watched now: Plex is not even asked to read it again; kept for later.
  const two = world();
  two.w.gone.add(67);
  two.w.watching = true;
  assert.equal(await two.s.mend('10', { by: 'look', limitMs: 60_000 }), 'watching');
  assert.deepEqual(two.w.refreshes, []);
  assert.equal(two.rec().open.length, 1);
  // Not known who watches: not now (rule 6).
  two.w.watching = null;
  assert.equal(await two.s.mend('10', { by: 'look', limitMs: 60_000 }), 'watching');
  assert.deepEqual(two.w.puts, []);
  // Plex silent about the file: nothing known, nothing saved (rule 6).
  const three = world();
  three.w.servedDown = true;
  assert.equal(await three.s.beforePlay('10'), 'unknown');
  assert.equal(three.rec()?.open.length ?? 0, 0);
  assert.deepEqual(three.w.refreshes, []);
});

test("two asks for one title at once are one mend (a play while the round mends it)", async () => {
  const { w, s } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  w.readTakes = 1;
  const [a, b] = await Promise.all([s.mend('10', { by: 'look', limitMs: 60_000 }), s.beforePlay('10')]);
  assert.equal(a, 'fixed');
  assert.equal(b, 'fixed');
  assert.deepEqual(w.refreshes, ['10']);
  assert.deepEqual(w.puts, ['900:68']);
});

test("a folder whose subtitle files CineHarbor changed is looked at after its scan: a gone file beside a video makes Plex read that title again; the saved line survives a restart", async () => {
  const { w, s, mem, rec } = world();
  w.selected.set('10', null);
  w.gone.add(70);
  w.folders.set('/Volumes/Big/Movies/Film (2026)', ['10']);
  w.recent = [];
  s.wrote('/Volumes/Big/Movies/Film (2026)');
  s.wrote('/Volumes/Big/Movies/Film (2026)');
  assert.equal(rec().folders.length, 1, 'written down once');
  await s.tick();
  assert.deepEqual(w.refreshes, [], 'not before its scan had time to end');
  // A restart: the line is read back from the store.
  const again = new StaleSubs({ get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k, v) => void mem.set(k, structuredClone(v)), plex: () => (s as unknown as { d: { plex: () => StalePlex } }).d.plex(), now: () => w.now, sleep: async (ms) => void (w.now += ms), log: () => {} });
  w.now += FOLDER_WAIT_MS;
  await again.tick();
  assert.deepEqual(w.refreshes, ['10']);
  assert.deepEqual(w.puts, [], 'nothing chosen: the choice did not point at it');
  assert.deepEqual(rec().folders, []);
});

test("every hour the titles on deck and the last played are looked at; a choice pointing at a gone file is mended there", async () => {
  const { w, s, rec } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  await s.tick();
  assert.equal(w.selected.get('10'), 68);
  assert.equal(rec().lastLook?.titles, 1);
  assert.equal(rec().lastLook?.dead, 1);
  // Within the hour: not looked at again.
  w.selected.set('10', 67);
  w.gone.add(68);
  w.subs.get('10')!.push(sub(67, 'he'));
  await s.tick();
  assert.equal(w.selected.get('10'), 67);
  w.now += LOOK_EVERY_MS;
  await s.tick();
  assert.notEqual(w.selected.get('10'), 67);
  // The library locked (a move, Stop everything): the round waits.
  const two = world();
  two.w.gone.add(67);
  const held = new StaleSubs({ get: () => null, set: () => {}, plex: () => null, held: () => 'library_move_running', log: () => {} });
  await held.tick();
  assert.deepEqual(two.w.refreshes, []);
});

test("State now says how many subtitle choices pointed at a gone file and how many were fixed; !! only for one not fixable for over a day", () => {
  const now = 2_000_000_000;
  assert.equal(staleLine(null, now), null);
  const r: StaleRecord = { open: [], found: 3, fixed: 3, since: now - 5 * DAY, folders: [] };
  const l = staleLine(r, now)!;
  // The machine's name is said once ("Plex subtitle choices: pointing at a gone file…"), not twice.
  assert.match(l.state, /^pointing at a gone file: 3 \(fixed 3\)/);
  assert.equal(l.machine, 'Plex subtitle choices');
  assert.deepEqual(l.broken, []);
  r.open = [{ ratingKey: '10', part: 900, dead: 67, lang: 'he', code: 'he', forced: false, hi: false, foundAt: now - 2 * 3_600_000, by: 'look', refreshes: 1 }];
  r.found = 4;
  assert.deepEqual(staleLine(r, now)!.broken, [], 'a few hours: still being mended');
  r.open[0].foundAt = now - STALE_LATE_MS - 1;
  const late = staleLine(r, now)!;
  assert.equal(late.broken.length, 1);
  assert.match(late.broken[0], /key 10/);
  assert.match(staleSection(r, now), /key 10: stream 67 on part 900 \(he\)/);
});

test("a part's subtitles are read with their language, flags, and whether each is a file beside the video", () => {
  const got = itemSubs({
    id: 900,
    Stream: [
      { id: 1, streamType: 2, selected: true },
      { id: 2, streamType: 3, languageCode: 'heb', key: '/library/streams/2', selected: true },
      { id: 3, streamType: 3, languageCode: 'eng', forced: true },
      { id: 4, streamType: 3, languageTag: 'fr-FR', hearingImpaired: true, title: 'SDH', key: '/library/streams/4' },
    ],
  })!;
  assert.equal(got.selected, 2);
  assert.deepEqual(got.subs.map((x) => [x.id, x.lang, x.code, x.forced, x.hi, x.sidecar, x.plain]), [
    [2, 'he', 'heb', false, false, true, true],
    [3, 'en', 'eng', true, false, false, true],
    [4, 'other', 'fr', false, true, true, false],
  ]);
});

test("State now has a line for Plex subtitle choices pointing at a gone file, read from the store, with its !!", async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const now = 2_000_000_000;
  const rec: StaleRecord = { open: [{ ratingKey: '10', part: 900, dead: 67, lang: 'he', code: 'he', forced: false, hi: false, foundAt: now - 2 * DAY, by: 'look', refreshes: 3 }], found: 2, fixed: 1, since: now - 9 * DAY, folders: [] };
  const lines = stateNow({ now, get: <T,>(k: string) => (k === STALE_KEY ? (rec as T) : null), holds: [], engines: { phase: 'ready' } } as never);
  const l = lines.find((x) => x.machine === 'Plex subtitle choices');
  assert.ok(l, 'a line of its own');
  assert.match(l!.state, /pointing at a gone file: 2 \(fixed 1\)/);
  assert.equal((l!.broken ?? []).length, 1);
});

test("a play waits up to 30 s for Plex to read the title again, saying so at once; past that it plays with no subtitle, and the owner's language comes back once Plex read it and the play ended", async () => {
  const { w, s, rec } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  w.readTakes = -1;
  let waiting = 0;
  const t0 = w.now;
  const got = await s.beforePlay('10', { onWait: () => waiting++ });
  assert.equal(waiting, 1, 'the page is told at once that the subtitles are being fixed');
  assert.equal(got, 'played_without');
  assert.ok(w.now - t0 >= 25_000 && w.now - t0 <= 30_000, 'waited close to its 30 s, no longer');
  assert.deepEqual(w.puts, ['900:0'], 'no subtitle for this play, rather than a certain failure');
  assert.equal(rec().open[0].noneOurs, true, 'saved as ours before it was set (rule 1)');
  assert.ok(rec().took?.some((x) => x.ms === null), 'the read that did not end in time is measured too');
  // Plex reads it later; while the title plays nothing is changed.
  w.pendingRefresh.push({ rk: '10', polls: 0 });
  w.watching = true;
  w.now += 3 * 60_000;
  await s.tick();
  assert.equal(w.selected.get('10'), null);
  // The play ended: the Hebrew file it became is chosen.
  w.watching = false;
  w.now += 3 * 60_000;
  await s.tick();
  assert.equal(w.selected.get('10'), 68);
  // The owner chose none himself since: kept (rule 2) — a choice of another subtitle meanwhile is kept the same way.
  const two = world();
  two.w.gone.add(67);
  two.w.readTakes = -1;
  assert.equal(await two.s.beforePlay('10'), 'played_without');
  two.w.selected.set('10', 70);
  two.w.pendingRefresh.push({ rk: '10', polls: 0 });
  two.w.now += 20 * 60_000;
  await two.s.tick();
  assert.equal(two.w.selected.get('10'), 70);
});

test("how long Plex takes to read one title again is measured, logged and kept for the report", async () => {
  const { w, s, rec } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  w.readTakes = 4;
  assert.equal(await s.beforePlay('10'), 'fixed');
  const took = rec().took ?? [];
  assert.equal(took.length, 1);
  assert.ok(took[0].ms !== null && took[0].ms >= 4_000 && took[0].ms <= 6_000, `${took[0].ms}`);
  assert.ok(w.logs.some((l) => /Plex read the title again in \d+(\.\d)? s/.test(l)));
  assert.match(staleSection(rec(), w.now), /Plex's read of one title again took: \d/);
});

test("the recent titles are looked at soon after Core starts, then every few hours", async () => {
  const { w, s, mem } = world();
  w.gone.add(67);
  w.renamed.set(67, sub(68, 'he'));
  // Looked at an hour ago, before a restart: the first round after the start looks all the same.
  mem.set(STALE_KEY, { open: [], found: 0, fixed: 0, since: w.now, folders: [], lastLook: { at: w.now - 3_600_000, titles: 1, dead: 0, unknown: 0 } });
  await s.tick();
  assert.equal(w.selected.get('10'), 68);
  w.selected.set('10', 67);
  w.gone.add(68);
  w.subs.get('10')!.push(sub(67, 'he'));
  w.now += 2 * 3_600_000;
  await s.tick();
  assert.equal(w.selected.get('10'), 67, 'not again within a few hours');
  assert.ok(LOOK_EVERY_MS >= 3 * 3_600_000);
});
