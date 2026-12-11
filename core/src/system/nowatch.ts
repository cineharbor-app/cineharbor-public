/**
 * The saved wait for "nobody watches" (docs 6.22, the disk placement plan's M3). A step that would disturb a viewing
 * (a restart of the engines, a probe on a disk) is not run at once: its wait is saved first (`waitNoViewing`), looked
 * at every minute, and the step runs once, when `nobodyWatching` says so. There is no ceiling and no drop: a wait of
 * days is a wait of days (a film every evening keeps it waiting; nothing is lost by that).
 *
 * The wait survives a restart of Core (it is stored). The step is run at most once: its record is saved as `running`
 * before it is called; a record found `running` at a start began before the restart, and is dropped, not run again:
 * a step saves its own phases, and carries on from them.
 */
import type { StateStore } from '../discovery/candidates.ts';

export const NOWATCH_KEY = 'nowatch.waits';
/** How often the saved waits are looked at. */
export const LOOK_EVERY_MS = 60_000;
/** A step is given this long; then the look goes on to the others (the step should have its own limits and phases). */
export const STEP_LIMIT_MS = 30 * 60_000;

export type NoViewingWait = { phase: 'waiting for no viewing' | 'running'; since: number; step: string; ranAt?: number };
type Waits = Record<string, NoViewingWait>;

export class NoViewingWaits {
  private steps = new Map<string, () => Promise<unknown>>();
  private looking: Promise<void> | null = null;
  private said = new Set<string>();

  constructor(
    private d: {
      state: Pick<StateStore, 'get' | 'set'>;
      /** `nobodyWatching` of `system/viewing.ts`, read from the store each time. */
      nobody: (now: number) => boolean;
      now?: () => number;
      log: (m: string) => void;
    },
  ) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }
  private read(): Waits {
    return { ...(this.d.state.get<Waits>(NOWATCH_KEY) ?? {}) };
  }
  private write(w: Waits) {
    this.d.state.set(NOWATCH_KEY, w);
  }

  /** The step a wait runs, by its name (so a wait saved before a restart finds it again). */
  register(step: string, fn: () => Promise<unknown>) {
    this.steps.set(step, fn);
  }

  /** Saves the wait (the intent, before anything else). A wait already saved under this key is kept as it is. */
  waitNoViewing(key: string, step: string): 'saved' | 'already' {
    const w = this.read();
    if (w[key]) return 'already';
    w[key] = { phase: 'waiting for no viewing', since: this.now(), step };
    this.write(w);
    this.d.log(`Waiting for no viewing: ${key} saved (runs once nobody has watched for 30 minutes)`);
    return 'saved';
  }

  /** At Core's start: a step left `running` began before the restart. It is not run a second time. */
  resumeAtStart() {
    const w = this.read();
    let changed = false;
    for (const [key, x] of Object.entries(w)) {
      if (x?.phase !== 'running') continue;
      delete w[key];
      changed = true;
      this.d.log(`Waiting for no viewing: ${key}: its step began before Core restarted — not run again (its own record carries on)`);
    }
    if (changed) this.write(w);
  }

  /** One look at every saved wait. One at a time: a look asked while one runs gets that one. */
  look(): Promise<void> {
    if (!this.looking) this.looking = this.lookOnce().finally(() => (this.looking = null));
    return this.looking;
  }

  private async lookOnce() {
    for (const key of Object.keys(this.read())) {
      // Read again for each (rule 3): an earlier step took time, and the record or the viewing moved meanwhile.
      const x = this.read()[key];
      if (!x || x.phase !== 'waiting for no viewing') continue;
      const fn = this.steps.get(x.step);
      if (!fn) {
        if (!this.said.has(key)) this.d.log(`Waiting for no viewing: ${key}: this Core knows no step "${x.step}" — it keeps waiting`);
        this.said.add(key);
        continue;
      }
      const t = this.now();
      if (!this.d.nobody(t)) continue;
      // Saved before the step is called (rule 1): a restart from here on never runs it twice.
      const w = this.read();
      if (w[key]?.phase !== 'waiting for no viewing' || w[key].since !== x.since) continue;
      w[key] = { ...x, phase: 'running', ranAt: t };
      this.write(w);
      this.d.log(`Waiting for no viewing: ${key}: nobody watches — its step runs now`);
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        Promise.resolve()
          .then(fn)
          .then(() => 'done'),
        new Promise<string>((r) => (timer = setTimeout(() => r('limit'), STEP_LIMIT_MS))),
      ])
        .catch((err) => `failed (${err instanceof Error ? err.message : String(err)})`)
        .finally(() => clearTimeout(timer));
      if (outcome !== 'done') this.d.log(`Waiting for no viewing: ${key}: its step ${outcome === 'limit' ? `has not ended after ${STEP_LIMIT_MS / 60_000} minutes` : outcome}`);
      if (outcome === 'limit') continue;
      const after = this.read();
      if (after[key]?.phase === 'running' && after[key].since === x.since) {
        delete after[key];
        this.write(after);
      }
    }
  }

  /** Looks every minute (the first a minute after the start). */
  start(): () => void {
    this.resumeAtStart();
    const id = setInterval(() => void this.look().catch((err) => this.d.log(`Waiting for no viewing: a look failed (${err instanceof Error ? err.message : String(err)})`)), LOOK_EVERY_MS);
    id.unref();
    return () => clearInterval(id);
  }
}

/** The instance while Core runs (null in tests): later steps register with it. */
export const noViewingWaits: { instance: NoViewingWaits | null } = { instance: null };

/** State now: one line per open wait. No ceiling by design: only a step that runs past its limit is marked. */
export function noViewingLines(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] }[] {
  const w = get<Waits>(NOWATCH_KEY) ?? {};
  return Object.entries(w)
    .filter(([, x]) => !!x && typeof x.since === 'number')
    .map(([key, x]) => {
      const broken: string[] = [];
      if (x.phase === 'running' && now - (x.ranAt ?? x.since) > STEP_LIMIT_MS) broken.push(`its step "${x.step}" has been running for ${Math.round((now - (x.ranAt ?? x.since)) / 60_000)} minutes`);
      return {
        machine: `Wait for no viewing: ${key}`,
        state: x.phase === 'running' ? `running its step "${x.step}"` : `waiting for no viewing to run "${x.step}"`,
        since: new Date(x.phase === 'running' ? (x.ranAt ?? x.since) : x.since).toISOString(),
        broken,
      };
    });
}
