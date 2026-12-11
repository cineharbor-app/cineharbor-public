/**
 * An engine that is silent, for the routes a screen reads to draw itself — and for nobody else.
 *
 * On Nov 15 the download program answered nobody for eight minutes (its VPN container was restarting), and every
 * page waited thirty seconds on it, again and again: the whole app looked dead while Core was up. A page does not
 * need to wait: it can be drawn from what did answer, with the silent engine's part said as "not known right now".
 *
 * So a page-loading GET route asks through `quick`: the call gets five seconds, and an engine that did not answer
 * in them counts as "not answering" for twenty seconds, in which the next page-loading requests are answered at
 * once without trying it. The first call after the twenty seconds is the probe (one at a time; while it is out the
 * others still answer at once).
 *
 * Rule 6 of the repository: "not answering" is told ONLY to screens. Nothing that acts, deletes, starts, stops,
 * pauses, resumes or moves, and nothing that decides a download or a file is "gone", may ask through here: those
 * keep the clients' own calls, limits and refusals. This memory is fed only by `quick` and read only by `quick` and
 * by State now's line (which says it and does nothing). `core/test/quickcallers.test.ts` lists every file that
 * uses it and fails for one outside the page-loading routes.
 */

/**
 * In the screens' words: the download program, the shows' and films' engines, the search engine, subtitles, the
 * engines' host (Docker), and the VPN's own container (asked from inside it, which is slow in its own way).
 */
export type EngineName = 'downloads' | 'shows' | 'films' | 'search' | 'subtitles' | 'host' | 'vpn';

/** How long a page-loading call may wait for an engine. */
export const QUICK_MS = 5_000;
/** How long an engine that did not answer is not tried again by a page. */
export const SILENT_MS = 20_000;

/**
 * "This engine is not answering right now", as a route's own error: the server answers it as the plain 503
 * `engines_unavailable` the screens already know how to read.
 */
export class EngineSilent extends Error {
  statusCode = 503;
  constructor(public engine: EngineName) {
    super('engines_unavailable');
    this.name = 'EngineSilent';
  }
}

/**
 * Whether an error says "no answer came": a call that ran into its time limit, or a connection that could not be
 * made in time. A refused connection is not one: an engine that is stopped refuses at once, there is nothing to
 * save by not asking it, and remembering it would hide the engines for twenty seconds after they start.
 * An answer with an error status is an answer.
 */
export function noAnswer(err: unknown): boolean {
  if (err instanceof EngineSilent) return true;
  const e = err as { name?: string; code?: string; cause?: { code?: string; name?: string } } | null;
  if (!e) return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || e.cause?.name === 'TimeoutError') return true;
  return ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(e.cause?.code ?? e.code ?? '');
}

/** `by`: the request whose call is the probe (its other questions are not refused while the probe is out). */
type Mark = { since: number; last: number; probing: boolean; by?: object };

/** What a call may say besides its engine: what to do with an answer that came late, a limit of its own. */
export type QuickOptions<T> = { late?: (value: T) => void; limitMs?: number };

/** The quick path as one request sees it (`SilentEngines.request`). */
export interface PageAsk {
  quick<T>(engine: EngineName, call: (limitMs: number) => Promise<T>, o?: QuickOptions<T> | ((value: T) => void)): Promise<T>;
  known<T>(engine: EngineName, call: (limitMs: number) => Promise<T>, o?: QuickOptions<T> | ((value: T) => void)): Promise<T | null>;
  silent(engine: EngineName): boolean;
}

export class SilentEngines implements PageAsk {
  private marks = new Map<EngineName, Mark>();
  /** A counter that orders the calls: when each began, and when each engine last answered. */
  private stamp = 0;
  private answeredAt = new Map<EngineName, number>();
  constructor(
    private now: () => number = Date.now,
    /** How long a page's call may wait (tests make it short). */
    readonly limitMs = QUICK_MS,
  ) {}

  /**
   * The quick path for ONE request of a page. A page's request asks an engine several questions (a title, its
   * episodes, its queue). When its first question is the probe, the others are not refused as "silent": they go
   * out with their own limit. Refused, a film that is downloading was drawn as "not downloaded" with a button to
   * search for it, and a show's page answered 503 right after its engine was back.
   */
  request(): PageAsk {
    const by = {};
    return {
      quick: (engine, call, o) => this.ask(engine, call, o, by),
      known: (engine, call, o) => this.ask(engine, call, o, by).catch(() => null),
      silent: (engine) => this.silent(engine),
    };
  }

  /**
   * One page-loading call to an engine. `call` is given the limit to pass on to the client (a call that ignores
   * it is still given up after the limit). Throws `EngineSilent` when the engine is not answering — at once when
   * that is already known. `late`: called with the answer when it came after the limit (for a list kept in memory:
   * the next request then has it); a late answer also ends the engine's silence.
   */
  quick<T>(engine: EngineName, call: (limitMs: number) => Promise<T>, o?: QuickOptions<T> | ((value: T) => void)): Promise<T> {
    return this.ask(engine, call, o);
  }

  private async ask<T>(engine: EngineName, call: (limitMs: number) => Promise<T>, o?: QuickOptions<T> | ((value: T) => void), by?: object): Promise<T> {
    const { late, limitMs = this.limitMs } = typeof o === 'function' ? { late: o } : (o ?? {});
    const began = ++this.stamp;
    const mark = this.marks.get(engine);
    if (mark?.probing) {
      // The probe is out. Only the other questions of the request that sent it go out too.
      if (!by || mark.by !== by) throw new EngineSilent(engine);
    } else if (mark) {
      if (this.now() - mark.last < SILENT_MS) throw new EngineSilent(engine);
      mark.probing = true;
      mark.by = by;
    }
    const answered = () => {
      this.answeredAt.set(engine, ++this.stamp);
      this.marks.delete(engine);
    };
    let timer: NodeJS.Timeout | undefined;
    let gaveUp = false;
    // (Inside a promise: a call that throws before it asks must not leave the probe marked as out for ever.)
    const asked = (async () => call(limitMs))();
    // What comes after the limit: an answer ends the silence; an error was already counted. Nothing in this chain
    // may be an unhandled rejection (that stops Core): not the call's own error, not one thrown by `late`.
    asked
      .then((v) => {
        if (!gaveUp) return;
        answered();
        late?.(v);
      })
      .catch(() => {});
    try {
      const value = await Promise.race([asked, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new EngineSilent(engine)), limitMs + 200)))]);
      answered();
      return value;
    } catch (err) {
      if (!noAnswer(err)) {
        // It answered (an error of its own, or a refusal): not silent.
        answered();
        throw err;
      }
      gaveUp = true;
      // An older question that gives up after a newer one was answered says nothing about now: the engine answers.
      if (began > (this.answeredAt.get(engine) ?? 0)) {
        const before = this.marks.get(engine);
        this.marks.set(engine, { since: before?.since ?? this.now(), last: this.now(), probing: false });
      }
      throw new EngineSilent(engine);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The same, with "not known" (null) in place of the error: for a part of a page that can be left out. */
  async known<T>(engine: EngineName, call: (limitMs: number) => Promise<T>, o?: QuickOptions<T> | ((value: T) => void)): Promise<T | null> {
    return this.ask(engine, call, o).catch(() => null);
  }

  /** Whether the engine is counted as not answering right now. Only to say so: never a reason to act. */
  silent(engine: EngineName): boolean {
    return this.marks.has(engine);
  }

  /** Which engines are counted as not answering, and since when (for State now's line). */
  said(): { engine: EngineName; since: number }[] {
    return [...this.marks].map(([engine, m]) => ({ engine, since: m.since }));
  }
}
