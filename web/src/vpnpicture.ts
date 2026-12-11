import type { Settings } from './api.ts';
import { kept } from './vpndraft.ts';

/**
 * The page's picture of the VPN (docs/STATE-MACHINES.md 13.3): what home last said about it, in one read
 * (`GET /api/vpn/credentials`) or in the answer of the one request that changes it (`POST /api/vpn/use`). Kept by
 * `App`, so it outlives a visit to the Settings page. A plain module (no React), so its plain tests can drive it with
 * a fake home and a fake clock (tools/shots/vpnpicture.test.mjs).
 */
export interface VpnRead {
  vpn: Settings['vpn'];
  hasKey: boolean;
  hasPresharedKey: boolean;
  hasNordToken: boolean;
  /** Whose key is stored: 'nordvpn', 'other:<provider>', 'unknown', or null when none ever was. */
  keyFor: string | null;
  /** The tag of the last VPN write home took (null: none yet). */
  tag: string | null;
  /** The holds on the engines: the new choice is used when everything starts again. */
  held: string[];
}

/** One request of the VPN form or the country picker: its own tag, the tag it was made on, a choice or a place. */
export interface UseBody {
  tag: string;
  on: string | null;
  vpn?: Settings['vpn'];
  place?: { serverCountries: string; serverCity?: string };
  nordvpnToken?: string;
  wireguardPrivateKey?: string;
  wireguardAddresses?: string;
  wireguardPresharedKey?: string;
  apply?: boolean;
}

export type Ending = { kind: 'ok'; answer: VpnRead } | { kind: 'refused'; code: string } | { kind: 'noAnswer' };
export type Sender = 'form' | 'picker';
/**
 * How a request ended whose card was gone by then (Settings left and opened again, the form closed): said under the
 * row on one visit (the wizard's step says a form's `notSaved` or `changed` when it is entered again), `at` the time of
 * its answer or of the read that decided it (an ok one is said only while it is true: `endedSays`). `notSaved`: a read
 * decided that a request with no answer was not taken; `changed`: a read showed that somebody else wrote meanwhile, or
 * home refused the request as stale, so his change may have been dropped (or stored before the other write: not
 * known). A decision or a refusal as stale whose card is on the screen but is taken away by the read that follows (the
 * picker, when the stored choice offers no place) counts as gone.
 */
export type Ended =
  | { who: Sender; kind: 'ok'; held: string[]; at: number }
  | { who: Sender; kind: 'refused'; code: string; at: number }
  | { who: Sender; kind: 'notSaved'; at: number }
  | { who: Sender; kind: 'changed'; at: number };

/** How long after its answer an ok ending ("Reconnecting — takes about a minute", or the held line) is still said. */
export const ENDED_OK_MS = 120_000;

/**
 * Whether the row says how the last request ended, at `now`: a refusal, a "not saved" or a "changed" whenever Settings is opened
 * next (it is what happened to his change); an ok answer only within two minutes of it. Later nothing is said about
 * it: the VPN reconnected long ago, or, when the engines were held, the choice still waits for them and the row does
 * not say so (no state of the row says it; the engines' own card says why they are held).
 */
export function endedSays(e: Ended | null, now: number): boolean {
  if (!e) return false;
  return e.kind !== 'ok' || now - e.at <= ENDED_OK_MS;
}

export interface Snapshot {
  /** What home last said (null before the first read). */
  pic: VpnRead | null;
  /** The picture was written since a screen began to watch it, and no refusal made it old since. */
  fresh: boolean;
  /** How many times the picture was written: a form makes its draft only from a write after its own read began. */
  gen: number;
  /** The last read failed and nothing newer came: "could not read". */
  readFailed: boolean;
  /** Which request is out. */
  sending: Sender | null;
  /**
   * A request that got no answer: home may or may not have taken it ("not known"). Its tag, the tag it was made on
   * (undefined: not known, after a reload of a page from before that did not keep it) and its whole body (null after a
   * reload: only the tag, the time, who sent it and the tag it was made on are kept in the browser's session storage,
   * never a key, a token or the draft).
   */
  lost: { tag: string; on: string | null | undefined; body: UseBody | null; who: Sender; gaveUpAt: number } | null;
  /** How the page's last request ended when the card that sent it was gone; null once another begins or Settings is left. */
  ended: Ended | null;
  /**
   * How the last "not known" was decided by a read, `n` counting them: `taken` (the read showed the request's own
   * tag), `changed` (it showed another tag than the one the request was made on: somebody else wrote meanwhile, so
   * the request can no longer land), `notSaved` (past the 20 seconds it still showed the tag the request was made on).
   */
  decided: { tag: string; who: Sender; taken: boolean; how: 'taken' | 'changed' | 'notSaved'; n: number } | null;
}

/**
 * Whether the country picker is offered (13.6 I4): with a fresh picture, only for a provider whose own key is stored.
 * Before the first read (by the page's copy of the choice), and while the picture is not fresh, nothing is claimed
 * about the key: a provider that takes a key gets the picker, which the page draws off until the read is in. Not
 * fresh: this visit's read is not in yet (also while it fails and is tried again), or home refused a request because
 * of what is stored (changed elsewhere, or the key is not there) and the read that follows is not in yet. A read that
 * fails later in the visit does not make the picture old. The one rule: the Settings page asks it to draw the picker,
 * and the picture asks it, with the picture it is about to write, whether a picker stays on the screen to say how a
 * pick ended.
 */
export function placeOffered(pic: VpnRead | null, fresh: boolean, copy: Settings['vpn']): boolean {
  const shown = pic?.vpn ?? copy;
  return (shown.provider === 'nordvpn' || shown.provider === 'other') && (!pic || !fresh || kept(pic, shown));
}

/** Home's own refusals of POST /api/vpn/use, with their status: an answer that carries one stored nothing. */
const REFUSALS: Record<string, number> = {
  bad_request: 400,
  provider_required: 400,
  key_required: 400,
  private_key_invalid: 400,
  preshared_key_invalid: 400,
  nordvpn_token_invalid: 400,
  vpn_changed: 409,
  key_missing: 409,
  nordvpn_unreachable: 503,
};

/**
 * Whether a refusal of the same request sent again (while it is not known whether home took the first copy) speaks for
 * both copies (docs/STATE-MACHINES.md 13.3). Home answers a copy whose tag it holds as done, so a refusal says home had
 * not stored the request when it refused this copy. The route waits for nothing but NordVPN, and its other checks read
 * only the body (the same in both copies) and what is stored under the tag the request was made on (the same while that
 * tag is home's): those refusals are the first copy's too. Two are not: NordVPN not answering this copy (the first may
 * still be waiting for NordVPN at home, and be stored a moment later) and "changed elsewhere" (the first may have been
 * stored before the other write).
 */
export const speaksForBothCopies = (code: string) => code !== 'nordvpn_unreachable' && code !== 'vpn_changed';

/**
 * A refusal of home: one of the route's codes with its status. Anything else is no answer: a cut connection, the
 * limit, a 5xx (also one with a body: home may have stored before it failed), an answer that cannot be read.
 */
export function isRefusal(e: unknown): boolean {
  const x = e as { status?: unknown; code?: unknown } | null;
  return !!x && typeof x.code === 'string' && REFUSALS[x.code] !== undefined && REFUSALS[x.code] === x.status;
}

/** How long a read or a request may take before the page gives it up (rule 7). */
export const LIMIT_MS = 30_000;
/** How often what is stored is read again after no answer, or after a read that failed. */
export const AGAIN_MS = 10_000;
/** A read begun this long after the page gave up a request is past home's own limit: another tag means not taken. */
export const DECIDES_AFTER_MS = 20_000;
/**
 * How old a kept request may be when the page is loaded and still be brought back: well past the page's own 30 seconds
 * and home's 20, and past the reload the version watcher makes after an update. An older one is found only when the
 * page comes back to a tab or an address it left long ago: no read can tell it anything about that request now.
 */
export const KEPT_FOR_MS = 3 * 60_000;

type Timer = unknown;
/** Where the tag, the time, the sender and the tag it was made on of a request that is out, or got no answer, outlive a reload of the page. */
interface Keep {
  load: () => string | null;
  save: (v: string | null) => void;
}
const KEEP_KEY = 'cineharbor.vpn.request';
/** The browser's session storage (this tab only; gone with it). It may be refused (a private window): then nothing is kept. */
const sessionKeep: Keep = {
  load: () => {
    try {
      return sessionStorage.getItem(KEEP_KEY);
    } catch {
      return null;
    }
  },
  save: (v) => {
    try {
      if (v === null) sessionStorage.removeItem(KEEP_KEY);
      else sessionStorage.setItem(KEEP_KEY, v);
    } catch {
      /* not kept: a reload then forgets the request, as before */
    }
  },
};
interface Io {
  read: (signal: AbortSignal) => Promise<VpnRead>;
  use: (body: UseBody, signal: AbortSignal) => Promise<VpnRead>;
  keep?: Keep;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => Timer;
  clearTimeout?: (t: Timer) => void;
}

export type VpnPicture = ReturnType<typeof makeVpnPicture>;

/**
 * The picture and its one rule: it is written only by the answer of the page's latest VPN read or request (one begun
 * earlier that answers later writes nothing). No read is begun while a request is out, and one request at a time.
 */
export function makeVpnPicture(io: Io) {
  const now = io.now ?? (() => Date.now());
  const later = io.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = io.clearTimeout ?? ((t: Timer) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const keep = io.keep ?? sessionKeep;
  // A request that was out, or got no answer, when the page was loaded again: "not known" again, decided by the same
  // reads. One that was still out counts as given up at the moment of the reload.
  const restored = (() => {
    try {
      const k = JSON.parse(keep.load() ?? 'null') as { tag?: unknown; at?: unknown; sent?: unknown; who?: unknown; on?: unknown } | null;
      if (!k || typeof k.tag !== 'string') return null;
      // Its time: when the page gave up, or, while it was out, when it was sent. Older than KEPT_FOR_MS it is dropped,
      // and nothing is said about it: the row shows what is stored. No time at all (a page from before) or a time
      // in the future (the clock went back): brought back, as before.
      const time = typeof k.at === 'number' ? k.at : typeof k.sent === 'number' ? k.sent : null;
      if (time !== null && now() - time > KEPT_FOR_MS) {
        keep.save(null);
        return null;
      }
      const at = typeof k.at === 'number' ? k.at : now();
      // Who sent it decides which card says how it ended (the picker's "location not saved"); anything else is the form's.
      const who: Sender = k.who === 'picker' ? 'picker' : 'form';
      // The tag it was made on (null: none was stored then): another tag decides "changed" at once, as without a
      // reload. An entry without it (kept by a page from before) is decided by its own tag or the 20 seconds only.
      const on = k.on === null || typeof k.on === 'string' ? k.on : undefined;
      return { tag: k.tag, on, body: null, who, gaveUpAt: at };
    } catch {
      return null;
    }
  })();
  let snap: Snapshot = { pic: null, fresh: false, gen: 0, readFailed: false, sending: null, lost: restored, ended: null, decided: null };
  /**
   * Keeps the tag, the time, who sent it and the tag it was made on of the request that is out (`at` null, `sent` the
   * time it went out) or got no answer (`at` the time the page gave up), and nothing else (tags are not secrets; never
   * a key, a token or the draft).
   */
  const remember = (out: { tag: string; who: Sender; on: string | null } | null) => {
    const k = out
      ? { tag: out.tag, at: null, sent: now(), who: out.who, on: out.on }
      : snap.lost
        ? { tag: snap.lost.tag, at: snap.lost.gaveUpAt, who: snap.lost.who, ...(snap.lost.on !== undefined ? { on: snap.lost.on } : {}) }
        : null;
    keep.save(k ? JSON.stringify(k) : null);
  };
  const listeners = new Set<() => void>();
  const set = (p: Partial<Snapshot>) => {
    snap = { ...snap, ...p };
    for (const l of listeners) l();
  };
  // The number of the latest read or request begun: only its answer writes.
  let latest = 0;
  let decisions = 0;
  let watchers = 0;
  // The cards on the screen now, by kind: a decision about a request whose kind of card is not there is kept for the
  // row (`ended`), since nothing else would say it.
  const cards: Record<Sender, number> = { form: 0, picker: 0 };
  /**
   * Whether a card of this kind is on the screen and stays there with the picture `r` is about to write: the form and
   * the wizard's step stay whatever is stored; the picker only when that picture offers a place (the page's own rule).
   */
  const stays = (who: Sender, r: VpnRead) => cards[who] > 0 && (who !== 'picker' || placeOffered(r, true, r.vpn));
  /**
   * A request refused as stale while the card that sent it was on the screen. That card says it only with the read
   * that follows (the form shows what is stored then; the picker may be taken away by it): until a read is in, who sent
   * it and whether that card is still there. A new request forgets it; leaving the page and a failed read do not.
   */
  let saying: { who: Sender; alive: () => boolean } | null = null;
  let timer: Timer | null = null;

  /** A signal that aborts after the limit, on the clock the picture is given (the browser's fake clock in tests). */
  const limited = () => {
    const stop = new AbortController();
    const t = later(() => stop.abort(new DOMException('The limit ran out', 'TimeoutError')), LIMIT_MS);
    return { signal: stop.signal, done: () => cancel(t) };
  };

  /** The next read, 10 seconds on: while "not known" stands, or after a failed read while a screen watches. */
  const again = () => {
    if (timer !== null || !(snap.lost || (snap.readFailed && watchers > 0))) return;
    timer = later(() => {
      timer = null;
      // Still wanted: a screen left since needs no more reads, but "not known" does.
      if (snap.lost || watchers > 0) read();
    }, AGAIN_MS);
  };

  const read = () => {
    if (snap.sending) return;
    const n = ++latest;
    const began = now();
    const { signal, done } = limited();
    io.read(signal).then(
      (r) => {
        done();
        if (n !== latest) return;
        const lost = snap.lost;
        // A refusal as stale is said by its card only when that card is still there with this read's picture.
        const refused = saying;
        saying = null;
        const unsaid = refused && !(refused.alive() && (refused.who !== 'picker' || placeOffered(r, true, r.vpn)));
        const written = { pic: r, fresh: true, gen: snap.gen + 1, readFailed: false, ...(unsaid ? { ended: { who: refused.who, kind: 'changed' as const, at: now() } } : {}) };
        const decide = (how: 'taken' | 'changed' | 'notSaved') => {
          const who = lost!.who;
          // Not taken, or somebody else wrote meanwhile, and no card of the kind that sent it stays there with this
          // picture to say so: the row says it (once). A "taken" is not kept: the row shows the stored choice, his.
          const kept = how !== 'taken' && !stays(who, r) ? { ended: { who, kind: how, at: now() } } : {};
          set({ ...written, lost: null, decided: { tag: lost!.tag, who, taken: how === 'taken', how, n: ++decisions }, ...kept });
        };
        if (lost && r.tag === lost.tag) decide('taken');
        // Home's tag is neither this request's nor the one it was made on: somebody else wrote, so home would refuse
        // this request as stale from now on, whenever it arrives.
        else if (lost && lost.on !== undefined && r.tag !== lost.on) decide('changed');
        else if (lost && began >= lost.gaveUpAt + DECIDES_AFTER_MS) decide('notSaved');
        else set(written);
        if (lost && !snap.lost) remember(null);
        again();
      },
      () => {
        done();
        if (n !== latest) return;
        set({ readFailed: true });
        again();
      },
    );
  };

  /**
   * Sends one request and says how it ended. Null: another is out, nothing sent. `sending` is set before anything is
   * awaited, so a second tap in the same task sends nothing. Every ending is handled here, also when the card that
   * sent it is gone (`alive()` false: Settings was left and maybe opened again): the picture then keeps how it ended
   * for the row, and reads at once when it is not fresh (a screen began to watch meanwhile), so Change and the
   * picker come back with that read.
   */
  const use = async (body: UseBody, who: Sender, alive: () => boolean = () => true): Promise<Ending | null> => {
    if (snap.sending) return null;
    const n = ++latest;
    // The very same request again (sent while it is not known whether home took the first copy).
    const resent = snap.lost?.tag === body.tag;
    saying = null;
    set({ sending: who, ended: null });
    remember({ tag: body.tag, who, on: body.on });
    const { signal, done } = limited();
    let end: Ending;
    try {
      end = { kind: 'ok', answer: await io.use(body, signal) };
    } catch (e) {
      const code = (e as { code?: string }).code ?? '';
      end = isRefusal(e) ? { kind: 'refused', code } : { kind: 'noAnswer' };
    } finally {
      done();
    }
    // Nothing else began meanwhile (no read while a request is out), so `n` is the latest.
    const mine = n === latest;
    const gone = !alive();
    if (end.kind === 'ok') {
      set({
        sending: null,
        ...(mine ? { pic: end.answer, fresh: true, gen: snap.gen + 1, readFailed: false } : {}),
        lost: null,
        ended: gone ? { who, kind: 'ok', held: end.answer.held, at: now() } : null,
      });
    } else if (end.kind === 'noAnswer') {
      // "Not known" is said by the row whether or not the card is there.
      set({ sending: null, lost: { tag: body.tag, on: body.on, body, who, gaveUpAt: now() } });
    } else if (end.code === 'vpn_changed') {
      // Somebody else changed the VPN meanwhile (a first copy, or the same request again: home may have stored the
      // first copy before the other write, so the row's sentence claims nothing about it). Said once: by the card
      // that sent it with the read that follows, or under the row. The picture is old until that read is in, and an
      // earlier copy with no answer can no longer land (home's tag moved on).
      if (!gone) saying = { who, alive };
      set({ sending: null, fresh: false, lost: null, ended: gone ? { who, kind: 'changed', at: now() } : null });
    } else {
      // A copy sent again refused by NordVPN not answering says nothing under the row: the first copy may still be
      // waiting for NordVPN at home, so "nothing was changed" may be untrue; "not known" stands and the reads decide.
      const quiet = resent && !speaksForBothCopies(end.code);
      const ended: Ended | null = gone && !quiet ? { who, kind: 'refused', code: end.code, at: now() } : null;
      if (end.code === 'key_missing') {
        // The key is not there: the picture is old until the read is in.
        set({ sending: null, fresh: false, ended });
      } else {
        // Nothing stored by this one. A copy of it that got no answer may still be waiting for NordVPN at home, so
        // "not known" stays until a read decides.
        set({ sending: null, ended });
      }
    }
    remember(null);
    // No read began while the request was out: one wanted meanwhile (a screen opened, a refusal) is made now.
    if (!snap.fresh) read();
    again();
    return end;
  };

  return {
    snapshot: () => snap,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    /** A screen that shows the VPN opens (Settings, the wizard's step): it reads now, and again after a failure. */
    watch: () => {
      watchers++;
      set({ fresh: false });
      read();
      return () => {
        watchers--;
      };
    },
    read,
    use,
    /** A card that sends requests (the form, the wizard's step, the picker) is on the screen; returns its leaving. */
    attach: (who: Sender) => {
      cards[who]++;
      return () => {
        cards[who]--;
      };
    },
    /** The Settings page is left, or the form opened: how a request ended has been said on this visit. */
    forgetEnded: () => {
      if (snap.ended) set({ ended: null });
    },
    /** Starts the reads that decide a "not known" restored after a reload (App calls it once). */
    start: () => again(),
  };
}

/** A new tag for one request (random, made here: crypto.randomUUID needs https, which home may not have). */
export function newTag(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
