import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { oneFileFromTar } from '../stack/docker.ts';
import { HttpError } from './http.ts';
import type { BazarrClient } from './bazarr.ts';

/**
 * The name the subtitle engine gives itself on the Hebrew site Wizdom.
 *
 * Wizdom refuses (520) every request whose User-Agent holds "Subliminal", and the engine's own Wizdom code names
 * itself `Subliminal/<version>` (Bazarr's `custom_libs/subliminal_patch/providers/wizdom.py`, `initialize`). So the
 * site never gave the engine a single subtitle (seen on the owner's Mac from Nov 4; the same request with any other
 * name is answered). The owner chose, on Nov 27, that CineHarbor changes that one name.
 *
 * After the engines start, Core reads that one file out of the container (`docker cp`, no program started inside it:
 * stack/execcount.ts), and when it holds exactly that one line, writes the file back with a plain name and asks the
 * engine to restart through its own API, so the site's code is read again. A new container (an image update) brings
 * the old file back: the container's id is kept with the outcome, and a container not seen before is looked at again.
 * Once per container: the same container is not read again unless the last try failed or its restart is still owed.
 */

export const WIZDOM_KEY = 'subtitles.wizdomName';
export const BAZARR_CONTAINER = 'cineharbor-bazarr';
/** Where the linuxserver image unpacks the engine (`/app/bazarr/bin`, its Dockerfile), and the site's code under it. */
export const WIZDOM_FILE = '/app/bazarr/bin/custom_libs/subliminal_patch/providers/wizdom.py';
/** The name written instead: plain, and without the word the site refuses. */
export const PLAIN_NAME = 'Bazarr';

/** The engine's own line, as its code has it (the quotes and spaces may differ). */
const OLD_LINE = /^([ \t]*)self\.session\.headers\[(['"])User-Agent\2\][ \t]*=[ \t]*(['"])Subliminal\/\{\}\3\.format\(__short_version__\)[ \t]*$/gm;
/** The line written in its place, indented as the old one was. */
const newLine = (indent: string) => `${indent}self.session.headers['User-Agent'] = '${PLAIN_NAME}'`;
/** Any line that sets the User-Agent with "Subliminal" in it, in whatever form. */
const ANY_SUBLIMINAL = /User-Agent.*subliminal/gi;

export type WizdomOutcome = 'changed' | 'restart owed' | 'already' | 'line not found' | 'file not found' | 'failed';

/** `subtitles.wizdomName`: the last outcome, for which container, and when. */
export interface WizdomRecord {
  /** The container's id (docker's), so a new container is looked at again. */
  container: string;
  outcome: WizdomOutcome;
  at: number;
  /** Why, in plain words (a failure's cause, what was found instead of the line, what the restart waits for). */
  why?: string;
  /** When the file was written (kept through "restart owed" and "changed"). */
  changedAt?: number;
}

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

export interface WizdomDeps {
  /** docker with a time limit (`docker()` of stack/docker.ts). */
  docker: (args: string[], limitMs: number) => Promise<string>;
  bazarr: () => Pick<BazarrClient, 'status' | 'post'>;
  state: Store;
  /** Null when the engine may be restarted now; else the reason it may not (a hold, a viewing, another restart). */
  mayRestart: () => string | null;
  log: (m: string) => void;
  now?: () => number;
  /** How long the engine is given to come back from its restart, and how often it is asked meanwhile. */
  restartWaitMs?: number;
  pollMs?: number;
}

/** What the file says: the text to write, or why nothing is written. */
export function plainNameText(text: string): { text: string } | { already: true } | { notFound: string } {
  const found = [...text.matchAll(OLD_LINE)];
  const anyCount = (text.match(ANY_SUBLIMINAL) ?? []).length;
  if (found.length === 1 && anyCount === 1) {
    if (/[^\x00-\x7f]/.test(text)) return { notFound: 'the file holds letters that are not plain ASCII; left alone' };
    return { text: text.replace(OLD_LINE, (_m, indent: string) => newLine(indent)) };
  }
  if (found.length > 1) return { notFound: `the line is there ${found.length} times` };
  if (anyCount) return { notFound: 'a "Subliminal" name is set in another form than the one known' };
  if (text.includes(`'User-Agent'] = '${PLAIN_NAME}'`)) return { already: true };
  return { notFound: 'no line sets the name to "Subliminal" (a newer engine may have changed it)' };
}

const message = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 160);
const noFile = (err: unknown) => /Could not find the file|No such container:path|no such file/i.test(message(err));

/**
 * One look, at the engines' start or (`restartOnly`) at the self-heal round while a restart is owed. Never throws:
 * every outcome, a failure too, is recorded, and a failure is tried again only at the next start.
 */
export async function plainWizdomName(d: WizdomDeps, o: { restartOnly?: boolean } = {}): Promise<WizdomRecord | null> {
  const now = d.now ?? Date.now;
  const before = d.state.get<WizdomRecord>(WIZDOM_KEY);
  if (o.restartOnly && before?.outcome !== 'restart owed') return null;
  let container = '';
  const save = (r: Omit<WizdomRecord, 'container' | 'at'>): WizdomRecord => {
    const rec = { container, at: now(), ...r };
    d.state.set(WIZDOM_KEY, rec);
    return rec;
  };
  try {
    container = (await d.docker(['inspect', '-f', '{{.Id}}', BAZARR_CONTAINER], 20_000)).trim();
  } catch (err) {
    // Rule 6: docker said nothing of the container. The record stays as it was if it is this round's restart only.
    if (o.restartOnly) return null;
    return save({ outcome: 'failed', why: `the container could not be looked at (${message(err)})` });
  }
  if (!container) return o.restartOnly ? null : save({ outcome: 'failed', why: 'docker named no container' });
  const same = before?.container === container;
  // This container was seen to its end already: nothing is read again until a new container comes.
  if (same && before && ['changed', 'already', 'line not found', 'file not found'].includes(before.outcome)) return before;
  // The restart was owed by another container (one that is gone): the new one is read from the start.
  if (o.restartOnly && !same) return null;

  if (!(same && before?.outcome === 'restart owed')) {
    let text: string | null;
    try {
      text = oneFileFromTar(await d.docker(['cp', `${BAZARR_CONTAINER}:${WIZDOM_FILE}`, '-'], 20_000));
    } catch (err) {
      if (noFile(err)) return save({ outcome: 'file not found', why: `no ${path.basename(WIZDOM_FILE)} at its place in the engine (a newer engine may keep it elsewhere)` });
      return save({ outcome: 'failed', why: `the file could not be read (${message(err)})` });
    }
    if (text === null) return save({ outcome: 'failed', why: 'docker gave no file back' });
    const plan = plainNameText(text);
    if ('already' in plan) {
      // Written by Core in this container, and its restart failed: the engine may still run the old code.
      if (same && before?.changedAt) {
        save({ outcome: 'restart owed', changedAt: before.changedAt, why: 'the last restart failed' });
        return restartForName(d, container);
      }
      return save({ outcome: 'already', why: `the engine already names itself "${PLAIN_NAME}" there` });
    }
    if ('notFound' in plan) {
      d.log(`Wizdom: the engine's name was not changed: ${plan.notFound}`);
      return save({ outcome: 'line not found', why: plan.notFound });
    }
    // Rule 1: "the file is being changed" is saved first (as a failure that names the write), so a Core restart cut in
    // between finds a file it wrote (`changedAt`) and goes on to the restart instead of calling it "already".
    const changedAt = now();
    save({ outcome: 'failed', changedAt, why: 'Core stopped while the file was written' });
    let dir: string | null = null;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-wizdom-'));
      const local = path.join(dir, path.basename(WIZDOM_FILE));
      fs.writeFileSync(local, plan.text, { mode: 0o644 });
      await d.docker(['cp', local, `${BAZARR_CONTAINER}:${WIZDOM_FILE}`], 20_000);
      // Read back: only a file that holds the new line is said to be changed.
      const back = oneFileFromTar(await d.docker(['cp', `${BAZARR_CONTAINER}:${WIZDOM_FILE}`, '-'], 20_000));
      if (back !== plan.text) return save({ outcome: 'failed', changedAt, why: 'the file read back is not the one written' });
    } catch (err) {
      // `changedAt` kept: a copy that failed late may have written the file, and a plain file found next goes to the restart.
      return save({ outcome: 'failed', changedAt, why: `the file could not be written (${message(err)})` });
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    d.log(`Wizdom: the subtitle engine now names itself "${PLAIN_NAME}" there; it is restarted to read it`);
    save({ outcome: 'restart owed', changedAt, why: 'the engine reads the new name when it starts again' });
  }
  return restartForName(d, container);
}

/** The engine started again after the file was written (by Core, by a stop for a library copy, by docker): it has the name. */
async function restartForName(d: WizdomDeps, container: string): Promise<WizdomRecord> {
  const now = d.now ?? Date.now;
  const rec = d.state.get<WizdomRecord>(WIZDOM_KEY)!;
  const changedAt = rec.changedAt ?? rec.at;
  const owed = (why: string): WizdomRecord => {
    const r = { container, outcome: 'restart owed' as const, at: now(), changedAt, why };
    d.state.set(WIZDOM_KEY, r);
    return r;
  };
  const done = (why?: string): WizdomRecord => {
    const r: WizdomRecord = { container, outcome: 'changed', at: now(), changedAt, ...(why ? { why } : {}) };
    d.state.set(WIZDOM_KEY, r);
    return r;
  };
  const failed = (why: string): WizdomRecord => {
    const r: WizdomRecord = { container, outcome: 'failed', at: now(), changedAt, why };
    d.state.set(WIZDOM_KEY, r);
    return r;
  };
  const b = d.bazarr();
  let started: number | undefined;
  try {
    started = (await b.status()).data?.start_time;
  } catch (err) {
    return owed(`the engine does not answer yet (${message(err)}); asked again later`);
  }
  if (typeof started === 'number' && started * 1000 > changedAt) return done('the engine started again after the change by itself');
  // Rule 3: asked after the reads above, right before the restart.
  const no = d.mayRestart();
  if (no) return owed(`the restart waits: ${no}`);
  try {
    await b.post('/system', { action: 'restart' }, 10_000);
  } catch (err) {
    // The engine ends itself before it answers: a cut connection is the restart under way. A refusal is not.
    if (err instanceof HttpError) return failed(`the engine refused the restart (${message(err)})`);
  }
  // Counted in tries, not on the clock: rule 7 holds whatever the clock does meanwhile (a Mac asleep, a test's clock).
  const pollMs = d.pollMs ?? 3000;
  const tries = Math.max(1, Math.ceil((d.restartWaitMs ?? 180_000) / pollMs));
  for (let i = 1; ; i++) {
    await new Promise((r) => setTimeout(r, pollMs));
    const s = await b.status().then((x) => x.data?.start_time, () => null);
    // An engine that names no start time: it answers again, which is all that can be told.
    if (s !== null && (typeof started !== 'number' || (typeof s === 'number' && s !== started))) break;
    if (i >= tries) return failed('the engine did not come back from its restart in time');
  }
  d.log('Wizdom: the subtitle engine restarted with its new name');
  return done();
}

/** One line for State now and the report: "Wizdom: name changed at …". Null: never looked at. */
export function wizdomLine(r: WizdomRecord | null | undefined): string | null {
  if (!r) return null;
  const t = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  switch (r.outcome) {
    case 'changed':
      return `Wizdom: name changed at ${t(r.changedAt ?? r.at)}${r.why ? ` (${r.why})` : ''}`;
    case 'restart owed':
      return `Wizdom: name changed at ${t(r.changedAt ?? r.at)}, the engine not restarted yet (${r.why ?? 'waiting'}; looked at ${t(r.at)})`;
    case 'already':
      return `Wizdom: the name was already plain (looked at ${t(r.at)})`;
    case 'line not found':
      return `Wizdom: name not changed, the line was not found (${r.why ?? ''}; looked at ${t(r.at)})`;
    case 'file not found':
      return `Wizdom: name not changed, the file was not found (looked at ${t(r.at)})`;
    case 'failed':
      return `Wizdom: changing the name failed at ${t(r.at)}: ${r.why ?? 'not known why'}; tried again at the next start of the engines`;
  }
}
