/**
 * Every order to play a title on a device (a TV, an Apple TV, AirPlay, Google Cast), as the page sent it: who asked
 * (the page and the button: `from`, the row's place in the sheet, whether it was the place used last, how long the
 * sheet had been open), and once (a tap id with its time).
 *
 * Why (26 November 2026): a play started on another room's TV, and nobody could tell which tap had sent it. Now:
 * - one log line per order, and the report's section "Play orders" (7 days; rating keys only, never a title);
 * - the same tap arriving twice (a tap repeated by a lost connection, a page sent again) plays once: the repeat is
 *   answered with the first answer. Ids are kept 10 minutes, saved before the play goes out (rule 1);
 * - a tap more than a minute old (an old page that sends its request again) is refused, with words.
 */
import type { StateStore } from '../discovery/candidates.ts';

export const TAP_KEEP_MS = 10 * 60_000;
export const TAP_STALE_MS = 60_000;
const KEEP_MS = 7 * 24 * 3_600_000;
const MAX = 500;
const KEY = 'tv.playOrders';

/** What the page says about the tap that asked for a play. */
export type TapOrder = { tap: string; at: number; from: string; row: number | null; last: boolean | null; sinceOpenMs: number | null; client: 'app' | 'browser' };
export type Answer = { code: number; body: unknown };
type Entry = {
  at: number;
  tap: string | null;
  tapAt: number | null;
  kind: string;
  device: string;
  key: string | null;
  from: string;
  row: number | null;
  last: boolean | null;
  sinceOpenMs: number | null;
  client: string;
  /** How it was answered (the HTTP code, and the error word if any). */
  code?: number;
  error?: string;
  /** The first answer, kept while the tap id is (10 minutes), for a repeat. */
  answer?: Answer;
};

const num = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null);

/** The page's `order` from a play request's body, checked; null: an older page that sends none. */
export function readOrder(body: unknown, userAgent: unknown): TapOrder | null {
  const o = (body as { order?: unknown } | null)?.order as Record<string, unknown> | undefined;
  if (!o || typeof o !== 'object') return null;
  if (typeof o.tap !== 'string' || !/^[A-Za-z0-9-]{8,40}$/.test(o.tap) || typeof o.at !== 'number' || !Number.isFinite(o.at)) return null;
  return {
    tap: o.tap,
    at: o.at,
    from: typeof o.from === 'string' && /^[A-Za-z]{1,24}$/.test(o.from) ? o.from : 'unknown',
    row: num(o.row, 99),
    last: typeof o.last === 'boolean' ? o.last : null,
    sinceOpenMs: num(o.sinceOpenMs, 24 * 3_600_000),
    client: typeof userAgent === 'string' && /CineHarborApp\//.test(userAgent) ? 'app' : 'browser',
  };
}

export class PlayOrders {
  static instance: PlayOrders | null = null;
  /** The answer of a tap still being worked on, for a copy of it that arrives meanwhile. */
  private pending = new Map<string, Promise<Answer>>();
  private now: () => number;
  constructor(
    private state: StateStore,
    private log: (m: string) => void = () => {},
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
  }

  private all(): Entry[] {
    const l = this.state.get<Entry[]>(KEY);
    return Array.isArray(l) ? l : [];
  }
  private write(list: Entry[]) {
    const now = this.now();
    // 7 days, 500 at most; a kept answer only while its tap id is.
    const kept = list.filter((e) => now - e.at <= KEEP_MS).slice(-MAX).map((e) => (e.answer && now - e.at > TAP_KEEP_MS ? { ...e, answer: undefined } : e));
    this.state.set(KEY, kept);
  }
  private put(e: Entry) {
    try {
      this.write([...this.all().filter((x) => x !== e && !(x.at === e.at && x.tap === e.tap && x.device === e.device)), e]);
    } catch {
      /* the play is not held up by its record */
    }
  }

  private line(e: Entry, note = '') {
    const sheet = e.row != null ? ` row ${e.row + 1}${e.last ? ' (the place used last)' : ''}` : '';
    const open = e.sinceOpenMs != null ? `, ${e.sinceOpenMs} ms after the sheet opened` : '';
    const result = e.code == null ? '' : ` → ${e.code}${e.error ? ` ${e.error}` : ''}`;
    this.log(`Play order: ${e.kind} ${e.device.slice(0, 16)} key ${e.key ?? '?'} from ${e.from}${sheet}${open}, tap ${e.tap ? e.tap.slice(0, 8) : 'none'}, ${e.client}${result}${note}`);
  }

  /**
   * One play order: refused when its tap is over a minute old, answered with the first answer when its tap id was
   * seen in the last 10 minutes, else played (`play`) and its answer kept. Every order writes one log line.
   */
  async run(kind: string, device: string, order: TapOrder | null, play: () => Promise<Answer & { key?: string | null }>): Promise<Answer> {
    const now = this.now();
    const base: Entry = { at: now, tap: order?.tap ?? null, tapAt: order?.at ?? null, kind, device, key: null, from: order?.from ?? 'unknown', row: order?.row ?? null, last: order?.last ?? null, sinceOpenMs: order?.sinceOpenMs ?? null, client: order?.client ?? 'browser' };
    if (order) {
      // A copy of a tap already seen: never played again.
      const seen = this.all().find((e) => e.tap === order.tap && now - e.at <= TAP_KEEP_MS);
      if (seen) {
        const wait = this.pending.get(order.tap);
        const ans: Answer = seen.answer ?? (wait ? await wait : { code: 409, body: { ok: false, error: 'already_asked' } });
        this.line({ ...base, key: seen.key }, ' (the same tap again: answered with the first answer, nothing played)');
        return ans;
      }
      if (now - order.at > TAP_STALE_MS) {
        const ans = { code: 409, body: { ok: false, error: 'stale_tap' } };
        const e = { ...base, code: 409, error: 'stale_tap' };
        this.put(e);
        this.line(e, ` (the tap was ${Math.round((now - order.at) / 1000)} s old: refused)`);
        return ans;
      }
    }
    // Saved before the play goes out: a copy that arrives after a restart finds it.
    this.put(base);
    const work = play().then(
      (r) => r,
      (err): Answer & { key?: string | null } => ({ code: 500, body: { ok: false, error: err instanceof Error ? err.message.split(/[: ]/)[0] : 'failed' } }),
    );
    const answer = work.then((r) => ({ code: r.code, body: r.body }));
    if (order) this.pending.set(order.tap, answer);
    try {
      const r = await work;
      const error = (r.body as { error?: unknown } | null)?.error;
      const done: Entry = { ...base, key: r.key ?? null, code: r.code, ...(typeof error === 'string' ? { error: error.slice(0, 40) } : {}), ...(order ? { answer: { code: r.code, body: r.body } } : {}) };
      this.put(done);
      this.line(done);
      return { code: r.code, body: r.body };
    } finally {
      if (order) this.pending.delete(order.tap);
    }
  }

  /** The report's section: every order of 7 days, oldest first, rating keys only. */
  section(): string {
    const list = this.all();
    if (!list.length) return '(no play order in 7 days)';
    return list
      .map((e) => {
        const tapAge = e.tapAt != null ? ` tap ${e.tap?.slice(0, 8)} ${Math.round((e.at - e.tapAt) / 1000)} s old` : ' no tap id';
        const sheet = e.row != null ? ` row ${e.row + 1}${e.last ? ' last-used' : ''}` : '';
        const open = e.sinceOpenMs != null ? ` sheet ${e.sinceOpenMs} ms` : '';
        return `${new Date(e.at).toISOString()} ${e.kind} ${e.device.slice(0, 16)} key ${e.key ?? '?'} from ${e.from}${sheet}${open} ${e.client}${tapAge} → ${e.code ?? 'no answer (restart?)'}${e.error ? ` ${e.error}` : ''}`;
      })
      .join('\n');
  }
}
