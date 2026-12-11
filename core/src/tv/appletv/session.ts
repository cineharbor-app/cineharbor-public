/**
 * What is said to an Apple TV after pair-verify: sealed messages on the same connection. In this step it is used
 * for one thing only, on the owner's tap: to ASK the box two questions (is it awake, which apps are on it) and
 * change nothing (docs/STATE-MACHINES.md 10.28, "Asking a box").
 *
 * WHERE THIS COMES FROM. Read in the open project pyatv on Nov 16, 2026 (`protocols/companion/connection.py`,
 * `protocol.py`, `api.py`); never tried on a real Apple TV before the owner's first ask:
 *   - every message is a frame of type 8 whose payload is sealed (ChaCha20-Poly1305) with the keys pair-verify
 *     left; the nonce is a count per direction, from 0; the four header bytes, which name the SEALED length, are
 *     the extra data;
 *   - a message is an OPACK dictionary: a request `{_i: name, _t: 2, _c: content, _x: number}`, its answer
 *     `{_t: 3, _x: the same number, _c: …}` (a refusal carries `_em`), an event `{_t: 1, _i: name, _c: …}`.
 *
 * WHAT IS SENT, AND WHY EACH (the lead's ruling: only what the two questions need; nothing whose purpose is
 * remote keys or touch, since nobody here can see the TV and nothing may show on it):
 *   - `_systemInfo`: who is asking. Every open implementation sends it first on every connection, and none shows
 *     a request answered without it. It names us to the box and asks nothing of its screen.
 *   - `TVRCSessionStart`: KEPT although it registers a "TV remote client", because pyatv's source says in so many
 *     words that tvOS does not answer `FetchAttentionState` until it was sent. It is not a key, a touch or a text.
 *   - `FetchAttentionState`, `FetchLaunchableApplicationsEvent`: the two questions. The first is asked again at
 *     the end: "asleep, then awake" in one trace shows that asking wakes a box.
 * THE REMOTE SERVICES' SESSION, ALWAYS (slice 2, S2-1). On the owner's real boxes (Nov 17, 2026) a SLEEPING
 * AppleTV14,1 refused every request with "not handled" (58822 = 65536 - 6714; -6714 is, as remembered, the system's
 * "not handled" error) until `_sessionStart` (service "com.apple.tvremoteservices", a session number of ours) was
 * sent on the connection; awake, the same box answered without it, and so did a sleeping AppleTV11,1. So every
 * session now sends `_sessionStart` right after `_systemInfo`, as the open implementations do on every connection,
 * and `_sessionStop` before the connection is closed: one path for every box in every state. A box that refuses
 * the session is asked all the same, and nothing is stopped that was not started.
 * THE ORDERS (slice 2, `actBox`), each only on the owner's tap: wake and sleep are the remote's keys `_hidC` 13 and
 * 12 sent as pyatv's `turn_on` / `turn_off` send them (the button UP only, `_hBtS: 2`); "Open Plex" is `_launchApp`
 * with the bundle id the box itself listed, sent only when the box lists it in this very session.
 * NEVER sent: `_touchStart`, `_tiStart`, `_interest` (a touch pad, typing, events), and no key but wake and sleep:
 * no source shows that these requests depend on them.
 *
 * THE TRACE IS THE PRODUCT. For each message: its name, the time to the answer, the answer's keys with the KIND
 * and size of each value. Never a value, but for three things: the word of the power state, the number of apps,
 * and Plex's own bundle id. A refusal's number (`_ec`) is printed as a number; its text never.
 * Each question stands alone: one that fails or gets no answer is said so and the next is still asked.
 */
import crypto from 'node:crypto';
import { Frame } from './frames.ts';
import { opackDecode, opackEncode, type OpackValue } from './opack.ts';
import { countNonce, seal, unseal } from './hap.ts';
import type { CompanionLink, LinkKeys, Trace } from './link.ts';
import { rtiClear, rtiField, rtiInsert, rtiKeyNames, rtiSession, rtiText } from './textinput.ts';

type Dict = { [key: string]: OpackValue };
const dictOf = (v: OpackValue | undefined): Dict | null => (v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) ? v : null);

/** The kind and size of a value, for the trace: never the value. */
export function kindOf(v: OpackValue | undefined): string {
  if (v === undefined) return 'missing';
  if (v === null) return 'nothing';
  if (typeof v === 'boolean') return 'yes/no';
  if (typeof v === 'number' || typeof v === 'bigint') return 'number';
  if (typeof v === 'string') return `text(${Buffer.byteLength(v)})`;
  if (Buffer.isBuffer(v)) return `bytes(${v.length})`;
  if (Array.isArray(v)) return `list(${v.length})`;
  return `dict(${Object.keys(v).length})`;
}
/**
 * The keys of a dictionary with the kind of each value. A key is spelled only when it is shaped like the link's
 * own names (letters, an underscore in front or not, 20 at most); any other is counted. `spell: false` (the list
 * of apps, whose keys are the apps): no key is spelled at all.
 */
export function shapeOf(d: Dict, spell = true): string {
  const all = Object.keys(d);
  const known = spell ? all.filter((k) => /^_?[A-Za-z]{1,20}$/.test(k)).slice(0, 8) : [];
  const rest = all.length - known.length;
  return `${known.map((k) => `${k}:${kindOf(d[k])}`).join(' ') || (rest ? '' : 'none')}${rest ? `${known.length ? ' and ' : ''}${rest} other` : ''}`;
}

/** The events a box is known to send by itself (pyatv). Any other name is only counted. */
const KNOWN_EVENTS = ['TVSystemStatus', 'SystemStatus', '_iMC'];
const LIMIT_UNASKED = 200;
/** The least time a question is sent with (see `ask`). */
const MIN_ASK_MS = 20;

export type Answer = { ok: true; ms: number; said: Dict } | { ok: false; ms: number; why: 'no_answer' | 'closed' | 'garbage' | 'said_no'; code?: number; domain?: string };

/** No line of a trace is longer than this: a longer one is cut and says so, so that it is never left out of a report. */
const LINE_MAX = 200;
const CUT = ' (cut)';
export const fitLine = (line: string) => (line.length <= LINE_MAX ? line : `${line.slice(0, LINE_MAX - CUT.length)}${CUT}`);
/**
 * The word a refusal carries in `_ed`: Apple's fixed name of the kind of error ("RPErrorDomain"), the same on
 * every box. Printed only when it is letters and nothing else (Apple's own names are): an error passed up from an app can
 * carry the app's bundle id here, and a name or an address must never reach a report. Anything else is only measured.
 */
const errorWord = (v: OpackValue | undefined) => (typeof v === 'string' && /^[A-Za-z]{1,40}$/.test(v) ? v : null);
/** The keys of a refusal's `_eu` (its "user info") under which Apple puts its own reason, in this order. */
const REASON_KEYS = ['BSErrorCodeDescription', 'NSLocalizedFailureReason', 'NSLocalizedDescription', 'NSLocalizedRecoverySuggestion', 'NSDebugDescription'];
/** Apple's own keys of a refusal's `_eu`: only these are spelled; any other key is only counted (it could be a name). */
const APPLE_EU_KEYS = [...REASON_KEYS, 'NSUnderlyingError', 'NSMultipleUnderlyingErrorsKey', 'NSLocalizedFailure', 'NSHelpAnchor'];
/**
 * A value that has the shape of Apple's codes: one word of letters starting upper case, and either ending in one of
 * the words Apple's codes end in, or one of the few codes of the app service that do not (FrontBoard's error code
 * names, as tvOS logs them; not checked against a box). Anything else, a one-word name too, is said by its length.
 */
const CODE_ENDS = /(Denied|Error|Failed|Invalid|NotFound|Unavailable)$/;
const KNOWN_CODES = ['Security', 'Locked', 'Unsupported', 'Busy'];
const appleCode = (v: string): boolean => /^[A-Z][A-Za-z]{1,39}$/.test(v) && (CODE_ENDS.test(v) || KNOWN_CODES.includes(v));
/** A refusal's `_eu`: Apple's own keys with the kind of each value, the others counted. */
function userInfoLine(eu: Dict): string {
  const all = Object.keys(eu);
  const known = all.filter((k) => APPLE_EU_KEYS.includes(k)).slice(0, 8);
  const rest = all.length - known.length;
  const shape = `${known.map((k) => `${k}:${kindOf(eu[k])}`).join(' ') || (rest ? '' : 'none')}${rest ? `${known.length ? ' and ' : ''}${rest} other` : ''}`;
  return `its _eu: ${shape}`;
}
/**
 * Apple's own reason in a refusal's `_eu`: the first reason key that holds a text. Spelled only when it has the shape
 * of Apple's codes (`appleCode`); else only its length. None: null.
 */
function userInfoReason(eu: Dict): string | null {
  const key = REASON_KEYS.find((k) => typeof eu[k] === 'string');
  if (!key) return null;
  const v = eu[key] as string;
  return appleCode(v) ? `Apple's reason: ${key} "${v}"` : `Apple's reason: ${key} (a text of ${v.length} letters, not printed)`;
}

export class SealedSession {
  private sent = 0;
  private read = 0;
  private xid = crypto.randomInt(0, 0x10000);
  private waiting = new Map<number, (said: Dict | 'gone') => void>();
  private events = new Map<string, number>();
  private otherEvents = 0;
  private strays = 0;
  private unasked = 0;
  /** Why the session can say no more: the connection is over, or a frame did not open. */
  private over: 'closed' | 'garbage' | null = null;

  private trace: Trace;
  constructor(private link: CompanionLink, private keys: LinkKeys, trace: Trace, private now: () => number = () => Date.now()) {
    // Every line of this session is cut to a length a report prints: a message that was sent always leaves its line.
    this.trace = (line) => trace(fitLine(line));
    link.taker = (f) => {
      if (f.type !== Frame.encrypted || !f.payload.length) return false;
      this.take(f.header, f.payload);
      return true;
    };
    const before = link.onEnd;
    link.onEnd = (why) => {
      this.end(why === 'garbage' ? 'garbage' : 'closed');
      before?.(why);
    };
  }

  private end(why: 'closed' | 'garbage'): void {
    if (this.over) return;
    this.over = why;
    for (const done of this.waiting.values()) done('gone');
    this.waiting.clear();
  }

  private take(header: Buffer, sealed: Buffer): void {
    if (this.over) return;
    const count = this.read++;
    let said: Dict | null;
    try {
      said = dictOf(opackDecode(unseal(this.keys.in, countNonce(count), sealed, header)));
    } catch (err) {
      // A frame that does not open cannot be passed over: every later one is read with a count that no longer fits.
      const opened = err instanceof Error && err.message.startsWith('opack_');
      this.trace(opened ? `a sealed frame opened and could not be read (the box's frame ${count + 1}, ${sealed.length} bytes)` : `a sealed frame did not open (the box's frame ${count + 1}, ${sealed.length} bytes): the connection was dropped`);
      if (opened) return void (++this.unasked > LIMIT_UNASKED && this.drop());
      return this.drop();
    }
    if (!said) return void (++this.strays, ++this.unasked > LIMIT_UNASKED && this.drop());
    const x = said._x;
    const waiting = said._t === 3 && typeof x === 'number' ? this.waiting.get(x) : undefined;
    if (waiting) {
      this.waiting.delete(x as number);
      return waiting(said);
    }
    // An event, or an answer nobody waits for: counted, never an error by itself.
    if (said._t === 1 && typeof said._i === 'string') {
      if (KNOWN_EVENTS.includes(said._i)) this.events.set(said._i, (this.events.get(said._i) ?? 0) + 1);
      else this.otherEvents++;
    } else this.strays++;
    if (++this.unasked > LIMIT_UNASKED) this.drop();
  }

  private drop(): void {
    this.end('garbage');
    this.link.drop();
  }

  /**
   * One request and its answer, within the limit. Never throws: what happened is the result, and one line of the
   * trace. `spell: false` keeps every key of the answer's content out of the trace (the list of apps); `label` is
   * the name the trace gives this asking when the same request is sent twice.
   */
  async ask(name: string, content: Dict, limitMs: number, spell = true, label = name, opts: { message?: boolean; quiet?: boolean } = {}): Promise<Answer> {
    const t0 = this.now();
    const took = () => Math.max(0, Math.round(this.now() - t0));
    // `quiet` (a key of the letter row): no line of its own, whatever came of it. A line per tap names its key, and the
    // keys in order spell the title; its caller counts what the box did not answer and traces the sum.
    const trace = opts.quiet ? () => {} : this.trace;
    if (this.over) {
      trace(`${label}: not asked (the connection was ${this.over === 'garbage' ? 'dropped' : 'gone'})`);
      return { ok: false, ms: 0, why: this.over };
    }
    // Less than this is no time for an answer: a question sent with it would only be said as unanswered. (A timer
    // may also fire a little before its time by the clock: what is left then is a few ms, never a real chance.)
    if (limitMs < MIN_ASK_MS) {
      trace(`${label}: not asked (the time of the whole asking was over)`);
      return { ok: false, ms: 0, why: 'no_answer' };
    }
    const x = this.xid++;
    const plain = opackEncode({ _i: name, _t: 2, _c: content, _x: x });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(plain.length + 16, 0);
    header[0] = Frame.encrypted;
    const said = await new Promise<Dict | 'gone' | 'late'>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(x);
        resolve('late');
      }, limitMs);
      this.waiting.set(x, (d) => (clearTimeout(timer), resolve(d)));
      if (!this.link.send(Buffer.concat([header, seal(this.keys.out, countNonce(this.sent++), plain, header)]))) {
        clearTimeout(timer);
        this.waiting.delete(x);
        resolve('gone');
      }
    });
    if (said === 'late') {
      trace(`${label}: no answer in ${took()} ms`);
      return { ok: false, ms: took(), why: 'no_answer' };
    }
    if (said === 'gone') {
      const why = this.over === 'garbage' ? 'garbage' : 'closed';
      trace(`${label}: no answer (${why === 'garbage' ? 'the connection was dropped' : 'the box closed the connection'} after ${took()} ms)`);
      return { ok: false, ms: took(), why };
    }
    const inner = dictOf(said._c);
    const shape = `keys ${shapeOf(said)}${inner ? `; content ${spell ? shapeOf(inner) : `${Object.keys(inner).length} entries, not spelled`}` : ''}`;
    if (said._em !== undefined || said._ec !== undefined) {
      // The refusal's number is a number of Apple's, the same on every box; its text is the box's own and is not printed.
      const word = errorWord(said._ed);
      // A refusal's message (`_em`) only where asked for (`_sessionStop`), and only when it is a short phrase of plain
      // letters: Apple's own fixed message ("Session not found"), never anything of the home.
      const message = opts.message && typeof said._em === 'string' && /^[A-Za-z]+( [A-Za-z]+){0,5}$/.test(said._em) && said._em.length <= 40 ? said._em : null;
      const parts = [typeof said._ec === 'number' && Number.isInteger(said._ec) && Math.abs(said._ec) < 1e9 ? `_ec ${said._ec}` : null, word ? `_ed ${word}` : null, message ? `_em ${message}` : null].filter(Boolean);
      const ec = parts.length ? ` (${parts.join(', ')})` : '';
      trace(`${label}: the box said no in ${took()} ms${ec}: ${shape}`);
      // What else the refusal says, on a line of its own: a real box refused to open Plex with an `_eu` of two keys.
      const eu = dictOf(said._eu);
      if (eu) {
        trace(`${label}: ${userInfoLine(eu)}`);
        const reason = userInfoReason(eu);
        if (reason) trace(`${label}: ${reason}`);
      }
      return { ok: false, ms: took(), why: 'said_no', ...(typeof said._ec === 'number' ? { code: said._ec } : {}), ...(word ? { domain: word } : {}) };
    }
    trace(`${label}: answered in ${took()} ms: ${shape}`);
    return { ok: true, ms: took(), said };
  }

  /**
   * One event to the box (`_t` 1: no answer comes, as pyatv's `_send_event`): the text field's `_tiC`. False when the
   * connection is over. The trace names the event and the size of its content only.
   */
  tell(name: string, content: Dict, label = name): boolean {
    if (this.over) {
      this.trace(`${label}: not sent (the connection was ${this.over === 'garbage' ? 'dropped' : 'gone'})`);
      return false;
    }
    const plain = opackEncode({ _i: name, _t: 1, _c: content, _x: this.xid++ });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(plain.length + 16, 0);
    header[0] = Frame.encrypted;
    const ok = this.link.send(Buffer.concat([header, seal(this.keys.out, countNonce(this.sent++), plain, header)]));
    this.trace(`${label}: ${ok ? 'sent' : 'not sent (the connection is gone)'}`);
    return ok;
  }

  /** What came that nobody asked for, since the session began: one line, names from the fixed list and counts. */
  notes(): string[] {
    const parts = [...this.events].map(([name, n]) => `${name} x${n}`);
    if (this.otherEvents) parts.push(`events of other names x${this.otherEvents}`);
    if (this.strays) parts.push(`answers nobody waited for x${this.strays}`);
    return parts.length ? [`came without being asked for: ${parts.join(', ')}`] : [];
  }
}

export type Power = 'awake' | 'asleep' | 'unknown';
export interface Asked {
  /** The power state before anything else was asked, and at the end. */
  power: Power;
  powerAtEnd: Power;
  /** How many apps the box listed; null: it did not say. */
  apps: number | null;
  plex: 'yes' | 'no' | 'unknown';
  /** Plex's own bundle id as the box listed it. The only app ever named. */
  plexId?: string;
  /** How many of the three questions (awake, the apps, awake again) the box answered at all, in the last try. */
  answered: number;
  /** How many of them it refused outright (it said no, rather than nothing), in the last try. */
  refused: number;
  /**
   * The box's user accounts (its profiles): their ids and names, 20 at most, names cut to 40 letters. Absent when the
   * box did not say. PERSONAL: shown on the owner's own screen only, never in a trace, a log or a report.
   */
  accounts?: { id: string; name: string }[];
}

const POWER_WORDS: Record<number, string> = { 1: 'asleep', 2: 'awake, showing its screen saver', 3: 'awake', 4: 'idle' };
/** The answer to the power question, as a word for the trace and for the card. */
function powerOf(a: Answer, name: string, trace: Trace): Power {
  if (!a.ok) return 'unknown';
  const state = dictOf(a.said._c)?.state;
  if (typeof state !== 'number' || !Number.isInteger(state) || state < 0 || state > 99) {
    trace(`${name}: its "state" is ${kindOf(state)}, not a small number: the box did not say`);
    return 'unknown';
  }
  trace(`${name}: the box is ${POWER_WORDS[state] ?? `in a state not known here (number ${state})`}`);
  return state === 1 ? 'asleep' : POWER_WORDS[state] ? 'awake' : 'unknown';
}

/** The service whose session registers the remote's requests on a connection (pyatv: `_sessionStart`). */
const REMOTE_SERVICES = 'com.apple.tvremoteservices';
const PLEX_ID = 'com.plexapp.plex';
/**
 * Is this bundle id Plex's? Its known id; or, so that another id of Plex's own is still found, an id of the usual
 * shape that begins "com.plexapp." or "tv.plex." (any capitals), with no part "plexamp" (Plex's music player is
 * another app). Nothing else: an id that merely holds the letters (a search app, a camera), or has "plex" as one
 * of its parts under somebody else's name, is not. It would be stored, printed and, later, opened.
 */
export function isPlexId(id: string): boolean {
  const low = id.toLowerCase();
  if (low === PLEX_ID) return true;
  if (!/^[a-z0-9][a-z0-9.-]{2,79}$/.test(low)) return false;
  return /^(com\.plexapp|tv\.plex)\.[a-z0-9]/.test(low) && !low.split('.').includes('plexamp');
}
/**
 * Is Plex among the apps the box listed (bundle id → shown name)? Only by an id that is Plex's (`isPlexId`).
 * Other apps that hold its letters, and apps that only call themselves "Plex", are counted for the trace and
 * nothing else: no id and no name of any other app is kept or said.
 */
export function findPlex(apps: Dict): { plex: 'yes' | 'no'; plexId?: string; how: string } {
  const ids = Object.keys(apps).slice(0, 4000);
  const exact = ids.find((id) => id.toLowerCase() === PLEX_ID);
  if (exact) return { plex: 'yes', plexId: exact, how: `yes, by its bundle id (${exact})` };
  const part = ids.find(isPlexId);
  if (part) return { plex: 'yes', plexId: part, how: `yes, by a bundle id that begins as Plex's do (${part})` };
  const holding = ids.filter((id) => /plex/i.test(id)).length;
  const named = ids.filter((id) => typeof apps[id] === 'string' && (apps[id] as string).trim().toLowerCase() === 'plex').length;
  return { plex: 'no', how: `no (other bundle ids that hold the letters 'plex': ${holding} · a name like Plex's with an id not like Plex's: ${named})` };
}

/** Who is asking, for `_systemInfo`. The values are pyatv's ("semi-random", it says); the two identifiers are ours. */
export interface Asker {
  /** A stable made-up identifier of ours for this box, and a text shaped like a device id. Never printed. */
  id: string;
  pubId: string;
  clientId: string;
}

/**
 * The box's half of the session id, as `_sessionStart`'s answer gives it, read in each form it may come in, and the
 * form said in fixed words (never the number). The real boxes answered with a number whose size nobody has seen;
 * the session of one of them could not be stopped ("Session not found"), and the old reading took anything but a
 * number from 0 to 2^32 - 1 silently as 0.
 */
export function sessionHalf(v: OpackValue | undefined): { half: bigint; shape: string } {
  if (v === undefined || v === null) return { half: 0n, shape: 'not said: 0 is used' };
  if (typeof v !== 'number' && typeof v !== 'bigint') return { half: 0n, shape: `not a number (${kindOf(v)}): 0 is used` };
  if (typeof v === 'number' && !Number.isInteger(v)) return { half: 0n, shape: 'not a whole number: 0 is used' };
  const n = BigInt(v);
  if (n < 0n) return n >= -(2n ** 31n) ? { half: BigInt.asUintN(32, n), shape: 'a negative number: its low 32 bits are used' } : { half: 0n, shape: 'a large negative number: 0 is used' };
  if (n < 2n ** 31n) return { half: n, shape: 'a number below 2^31' };
  if (n < 2n ** 32n) return { half: n, shape: 'a number of 2^31 or more (below 2^32)' };
  if (n >> 32n === 0xffffffffn && n < 2n ** 64n) return { half: BigInt.asUintN(32, n), shape: 'a 64-bit number whose high half is all ones (a negative 32-bit number): its low half is used' };
  return { half: 0n, shape: 'a number above 2^32: 0 is used' };
}

/** The remote services' session: the box's half of its id and ours, as `_sessionStart` gave them. */
interface Session {
  theirs: bigint;
  ours: bigint;
  high: boolean;
}
/** "Not found" as a real box said it to a `_sessionStop` (58809 = 65536 - 6727). */
const NOT_FOUND = 58809;
const STOP_FORMS = ["the box's half high, ours low, as the open implementation sends it", "ours high, the box's half low", "the box's half alone", 'ours alone'];
/** Who asks, and the remote services' session: sent at the start of every session. Gives the session to stop, or null. */
async function openSession(s: SealedSession, who: Asker, left: () => number, trace: Trace): Promise<Session | null> {
  await s.ask('_systemInfo', { _bf: 0, _cf: 512, _clFl: 128, _i: who.id, _idsID: who.clientId, _pubID: who.pubId, _sf: 256, _sv: '170.18', model: 'iPhone10,6', name: 'CineHarbor' }, left());
  const ours = crypto.randomInt(0, 0x100000000);
  const started = await s.ask('_sessionStart', { _srvT: REMOTE_SERVICES, _sid: ours }, left());
  if (!started.ok) {
    trace('the session of the remote services was not started: the questions are asked all the same');
    return null;
  }
  const { half, shape } = sessionHalf(dictOf(started.said._c)?._sid);
  trace(`_sessionStart: the box's half of the session id is ${shape}`);
  return { theirs: half, ours: BigInt(ours), high: half >= 2n ** 31n };
}
/** A session that was started is stopped before the connection is closed (two seconds at most; its failing changes nothing). */
async function closeSession(s: SealedSession, session: Session | null, left: () => number, trace: Trace, switched = false): Promise<void> {
  if (!session) return;
  // How a box finds the session to stop is not known for certain: the open implementation sends the box's half high
  // and ours low, and on the owner's boxes that was answered once and "Session not found" twice. So the forms are
  // tried in turn, each only after the one before was answered "not found" (58809): the first that is found ends it.
  const forms = [(session.theirs << 32n) | session.ours, (session.ours << 32n) | session.theirs, session.theirs, session.ours];
  // After an answered switch an AppleTV11,1 found the session by our half alone (form 4), and not by the others: the
  // switch seems to replace the remote session. So form 4 comes first then; the others stay as fall-backs.
  const order = switched ? [4, 1, 2, 3] : [1, 2, 3, 4];
  if (switched) trace('_sessionStop: a switch was answered in this session, so our half alone is tried first');
  for (const [at, n] of order.entries()) {
    const label = n === 1 ? '_sessionStop' : `_sessionStop (form ${n}: ${STOP_FORMS[n - 1]})`;
    const stopped = await s.ask('_sessionStop', { _srvT: REMOTE_SERVICES, _sid: forms[n - 1] }, Math.min(2000, left()), true, label, { message: true });
    if (stopped.ok) {
      if (at > 0) trace(`_sessionStop: found under form ${n} (${STOP_FORMS[n - 1]})`);
      return;
    }
    if (n === 1 && stopped.why === 'said_no') trace(`_sessionStop: the box's half of the session id was 2^31 or more: ${session.high ? 'yes' : 'no'}`);
    // Only "not found" is worth another form; silence, a closed connection or another "no" ends the stop here.
    if (stopped.why !== 'said_no' || stopped.code !== NOT_FOUND) return;
  }
  trace('_sessionStop: the session was not found under any of the four forms of its id');
}
/** The message the power question needs (pyatv: tvOS does not answer it without), asked once per session. */
const powerReady = (s: SealedSession, left: () => number) => s.ask('TVRCSessionStart', { ProtocolVersionKey: '1.2' }, left());

/**
 * The asking itself, on a connection that pair-verify just proved: the two questions, each on its own, and
 * nothing that changes anything on the box. `until` is when the whole asking must be over (by `now`).
 */
export async function askBox(link: CompanionLink, keys: LinkKeys, who: Asker, limits: { stepMs: number; until: number }, rawTrace: Trace, now: () => number = () => Date.now()): Promise<Asked> {
  const trace: Trace = (line) => rawTrace(fitLine(line));
  const s = new SealedSession(link, keys, trace, now);
  const left = () => Math.min(limits.stepMs, limits.until - now());
  const session = await openSession(s, who, left, trace);
  const refusedBy = (a: Answer) => (!a.ok && a.why === 'said_no' ? 1 : 0);
  await powerReady(s, left);
  const first = await s.ask('FetchAttentionState', {}, left());
  const out: Asked = { power: powerOf(first, 'FetchAttentionState', trace), powerAtEnd: 'unknown', apps: null, plex: 'unknown', answered: first.ok ? 1 : 0, refused: refusedBy(first) };
  const list = await s.ask('FetchLaunchableApplicationsEvent', {}, left(), false);
  out.refused += refusedBy(list);
  if (list.ok) {
    out.answered++;
    const apps = dictOf(list.said._c);
    if (!apps) trace(`FetchLaunchableApplicationsEvent: its content is ${kindOf(list.said._c)}, not a list of apps: the box did not say`);
    else {
      const texts = Object.values(apps).filter((v) => typeof v === 'string').length;
      const found = findPlex(apps);
      out.apps = Object.keys(apps).length;
      out.plex = found.plex;
      if (found.plexId) out.plexId = found.plexId;
      trace(`apps listed: ${out.apps}${texts === out.apps ? '' : ` (${out.apps - texts} whose name is no text)`}`);
      trace(`Plex among them: ${found.how}`);
    }
  }
  const accounts = readAccounts(await s.ask('FetchUserAccountsEvent', {}, left(), false), trace);
  if (accounts) out.accounts = accounts;
  const again = 'FetchAttentionState (again, at the end)';
  const last = await s.ask('FetchAttentionState', {}, left(), true, again);
  out.refused += refusedBy(last);
  if (last.ok) out.answered++;
  out.powerAtEnd = powerOf(last, again, trace);
  if (out.power === 'asleep' && out.powerAtEnd === 'awake') trace('the box was asleep when asked and awake at the end: the asking woke it');
  await closeSession(s, session, left, trace);
  s.notes().forEach(trace);
  return out;
}

/**
 * The box's user accounts from the answer to `FetchUserAccountsEvent` (pyatv: its content is account id → name).
 * Ids are kept as text, names cleaned and cut; 20 at most. The trace says how many, never an id or a name.
 */
function readAccounts(a: Answer, trace: Trace): { id: string; name: string }[] | null {
  const list = a.ok ? dictOf(a.said._c) : null;
  if (!list) {
    // Unanswered or not asked: the request's own line says so already.
    if (a.ok || a.why === 'said_no') trace('user accounts: the box did not say');
    return null;
  }
  trace(listShape(list));
  const all = Object.entries(list).filter(([id, name]) => id.length > 0 && id.length <= 200 && typeof name === 'string');
  const kept = all.slice(0, 20).map(([id, name]) => ({ id, name: cleanName(name as string) }));
  trace(`user accounts: ${Object.keys(list).length}${kept.length < Object.keys(list).length ? ` (${kept.length} kept)` : ''}`);
  return kept;
}
/**
 * What the list of accounts holds, for a report: the count, and the kind of each entry with no size (a text's
 * length would tell a name's). A box with two profiles listed one: this line shows what its list held.
 */
function listShape(list: Dict): string {
  const kinds = Object.values(list).map((v) => (typeof v === 'string' ? 'text' : Buffer.isBuffer(v) ? 'bytes' : kindOf(v)));
  const n = kinds.length;
  const same = n > 0 && kinds.every((k) => k === kinds[0]);
  const what = !n ? '' : same ? `, ${n === 1 ? 'a' : 'each a'} ${kinds[0]}` : `: ${kinds.slice(0, 20).join(', ')}${n > 20 ? ` and ${n - 20} more` : ''}`;
  return `the list of accounts: ${n} ${n === 1 ? 'entry' : 'entries'}${what}`;
}
/** A name from a box, made safe to show on the owner's screen: no control or direction characters, cut to 40. */
// eslint-disable-next-line no-control-regex
const cleanName = (text: string) => text.replace(/[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

/** An order of the owner's (slice 2): wake, sleep, or open Plex by the bundle id the box itself listed. */
/**
 * `play` (L1, after the first real tries): open Plex plain, let it settle, then one link to the title. `link` is the
 * form for this tap with its letter (the trace names the letter only, never the link: it holds the title's and the
 * server's ids); `warm`: CineHarbor opened Plex on this box a short while ago (a shorter settle).
 */
export type Order = { what: 'wake' } | { what: 'sleep' } | { what: 'plex'; plexId: string; profile?: string } | { what: 'play'; plexId: string; profile?: string; link: { form: string; url: string }; warm: boolean; search?: SearchPlay };
/**
 * Play by Plex's own Search (atv-search-1): what to type and how to start it. `text` is the title as Plex knows it
 * (a show's for an episode); never traced. `watch` reads Plex's sessions for this box (the pairing's watch).
 */
export interface SearchPlay {
  text: string;
  /** An episode: the show's page is opened and nothing more (choosing the episode is step 2). */
  episode: boolean;
  /** Plex keeps a position for it: Plex asks Resume or Play from the beginning after Play. */
  resume: boolean;
  fromStart: boolean;
  watch: (limitMs: number) => Promise<'this' | 'other' | 'none'>;
  /**
   * Plex's sessions read once: what plays or is paused on this box now, this title or another (Plex not answering:
   * nothing).
   */
  busy: () => Promise<BoxNow>;
  /**
   * The owner's own tap after the box was found busy: `stop` what is on it (another title) and play this one, or
   * `continue` this title where it is paused. Never done without it. `replace` (item 1: a new title chosen from the
   * watch sheet ends what plays there by itself): `stop` for another title, `continue` for this one paused.
   */
  takeOver?: 'stop' | 'continue' | 'replace';
  /** The play is still live (not stopped, forgotten, or Core stopping): checked before every key. */
  live: () => boolean;
}
/** What Plex's sessions say is on the box: this title or another, playing (or loading) or paused; or nothing. */
export type BoxNow = { item: 'this' | 'other'; state: 'playing' | 'paused' } | null;
/** How a play by Search ended, before Plex's sessions were read. */
export type SearchEnd = 'no_title' | 'box_playing' | 'box_paused_same' | 'not_stopped' | 'plex_not_reopened' | 'search_not_open' | 'not_typed' | 'connection_lost' | 'show_open' | 'play_sent';
export interface Acted {
  what: Order['what'];
  /**
   * What became of the order: the box answered it, refused it, did not answer it; for Plex, it was not sent because
   * the box does not list Plex now, or because its list did not come; for Plex after an answered switch, both
   * launches refused by the app service (Plex may well be open: tvOS brings it back itself after the switch).
   */
  sent: 'answered' | 'refused' | 'no_answer' | 'not_listed' | 'not_confirmed' | 'not_taken_after_switch';
  /** What the box said of its power before the order, and last after it. */
  before: Power;
  after: Power;
  /**
   * Open Plex only: what became of the switch to the profile chosen for Plex — none chosen, switched (the box
   * answered), refused, no answer, not listed now, or the list of accounts did not come.
   */
  profile?: 'none' | 'switched' | 'refused' | 'no_answer' | 'not_listed' | 'list_not_come';
  /** Open Plex only: the box was not awake (or did not say), and took the wake key sent first. */
  wokeFirst?: boolean;
  /** Play only: the letter of the link form the box took, or null when it refused it or did not answer. */
  link?: string | null;
  /** Play only: what Plex's sessions showed on the box after the link (set by the pairing): this item, another, none. */
  seen?: 'this' | 'other' | 'none';
  /** Play by Search: how far it went (fixed words, in order), how it ended, and whether another title was stopped. */
  search?: { end: SearchEnd; reached: string[]; stopped?: boolean };
}
/** Switches the box to the chosen account (pyatv: `SwitchUserAccountEvent {SwitchAccountID}`), if the box lists it now. */
async function switchProfile(s: SealedSession, account: string, left: () => number, trace: Trace): Promise<NonNullable<Acted['profile']>> {
  const list = await s.ask('FetchUserAccountsEvent', {}, left(), false);
  const accounts = list.ok ? dictOf(list.said._c) : null;
  if (!accounts) {
    trace('the list of accounts did not come: no switch');
    return 'list_not_come';
  }
  // A list of one is switched to all the same: a box with two profiles listed one.
  trace(listShape(accounts));
  if (!Object.keys(accounts).includes(account)) {
    trace('the chosen account is not listed now: no switch');
    return 'not_listed';
  }
  const switched = await s.ask('SwitchUserAccountEvent', { SwitchAccountID: account }, left(), false);
  trace(`switched to the chosen account: ${switched.ok ? 'answered' : switched.why === 'said_no' ? 'said no' : 'no answer'}`);
  return switched.ok ? 'switched' : switched.why === 'said_no' ? 'refused' : 'no_answer';
}
/** After a switch, the box is asked whether it is awake this many times at most before Plex is opened. */
const SETTLE_TRIES = 8;
/** After a switch Plex is launched this many times at most in one order; again only after a refusal of the app service. */
const LAUNCH_TRIES = 2;
/** The refusal an AppleTV11,1 gave a launch 10 ms after an answered switch (`_ec` 1). */
const APP_SERVICE = 'FBSOpenApplicationServiceErrorDomain';
type ActLimits = { stepMs: number; until: number; pollMs: number; polls: number; launchGapMs?: number; playSettleColdMs?: number; playSettleWarmMs?: number; searchWaits?: Partial<typeof SEARCH_WAITS> };
const wait = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
/**
 * After an answered switch the box is given time to settle before Plex is opened: it is asked whether it is awake
 * every `pollMs` until it says so, `SETTLE_TRIES` times at most. From one report: the switch selected the profile and
 * tvOS brought Plex back by itself, and our launch 10 ms after the switch was refused meanwhile.
 */
async function settle(s: SealedSession, limits: ActLimits, left: () => number, now: () => number, trace: Trace, after: 'switch' | 'wake' = 'switch'): Promise<void> {
  for (let n = 1; n <= SETTLE_TRIES; n++) {
    if (n > 1) await wait(Math.min(limits.pollMs, limits.until - now()));
    const label = `FetchAttentionState (${after === 'wake' ? 'waking' : 'settling'}, ${n})`;
    const a = await s.ask('FetchAttentionState', {}, left(), true, label);
    if (powerOf(a, label, trace) === 'awake') return;
    // A connection that is over answers nothing more: no more lines for it.
    if (!a.ok && (a.why === 'closed' || a.why === 'garbage')) return;
  }
  trace(`the box did not say it was awake within ${SETTLE_TRIES} askings${after === 'wake' ? ' after the wake key' : ''}: Plex is opened all the same`);
}
/**
 * `_launchApp`; after an answered switch, once more after a refusal of the app service, `launchGapMs` later, while
 * the order's time lasts. Opening an app that is already open changes nothing, so the second try is harmless.
 */
async function launch(s: SealedSession, plexId: string, switched: boolean, limits: ActLimits, left: () => number, now: () => number, trace: Trace): Promise<Answer> {
  const gap = limits.launchGapMs ?? 2000;
  for (let n = 1; ; n++) {
    const a = await s.ask('_launchApp', { _bundleID: plexId }, left(), true, `_launchApp (try ${n})`);
    if (a.ok || !switched || n === LAUNCH_TRIES || a.why !== 'said_no' || a.domain !== APP_SERVICE) return a;
    // Another try needs the gap and a second for its answer within the order's time.
    if (limits.until - now() < gap + 1000) {
      trace('_launchApp: no time is left for another try');
      return a;
    }
    await wait(gap);
  }
}
/**
 * The title by a link (L1), once Plex was opened plain: Plex is given time to settle (the box tells nothing of the app
 * in front, so a fixed time is the honest limit: longer on a cold start), the box is asked whether it is awake, and
 * then the one link, `_launchApp {_urlS}` as pyatv's `launch_app` sends a URL. One form per tap; nothing is sent
 * after it but the power question (on the new Plex app a remote key plays whatever item has the focus).
 */
async function playLink(s: SealedSession, order: Extract<Order, { what: 'play' }>, out: Acted, limits: ActLimits, left: () => number, now: () => number, trace: Trace): Promise<void> {
  const ms = order.warm ? (limits.playSettleWarmMs ?? 2000) : (limits.playSettleColdMs ?? 6000);
  trace(`Plex was opened (${order.warm ? 'it was open a short while ago' : 'a cold start'}): settling ${+(ms / 1000).toFixed(1)} s before the link`);
  await wait(Math.min(ms, limits.until - now()));
  for (let n = 1; n <= 4; n++) {
    const label = `FetchAttentionState (before the link${n > 1 ? `, ${n}` : ''})`;
    const a = await s.ask('FetchAttentionState', {}, left(), true, label);
    if (powerOf(a, label, trace) === 'awake' || (!a.ok && (a.why === 'closed' || a.why === 'garbage'))) break;
    if (n < 4) await wait(Math.min(limits.pollMs, limits.until - now()));
  }
  const l = await s.ask('_launchApp', { _urlS: order.link.url }, left(), true, `_launchApp (link, form ${order.link.form})`);
  out.link = l.ok ? order.link.form : null;
  if (!l.ok) trace(`the box did not take the link (form ${order.link.form}): nothing more is sent; Plex stays open`);
}
/** The keys of the remote (pyatv's `HidCommand`): only these two are ever sent in this step. */
const KEYS = { wake: 13, sleep: 12 } as const;

/**
 * The keys that walk Plex's tvOS app to its Search and through it (atv-search-1), as data: a fix after the owner's
 * try is one line here. Plex opened plain stops on Home with its sidebar shown (the owner's tries on 0.9.271 to
 * 0.9.277), Search just above Home in it. On the sidebar Menu leaves Plex: since atv-busy that is used on purpose
 * (`toPlexHome`), and Plex is opened again at its root.
 */
export const PLEX_SEARCH = {
  /**
   * A clean Plex for every search (the owner's idea, atv-busy): whatever screen Plex was left on (a title's page, a
   * search, deep in a show), Back step by step walks out of it and, at Plex's root, out of Plex to the TV's home; more
   * Backs there do nothing. The box tells nothing of the screen in front, so the count is fixed: six, more than Plex's
   * deepest walk seen. Then Plex is opened again: from the TV's home it comes back at its root (Home, sidebar shown).
   */
  toPlexHome: ['menu', 'menu', 'menu', 'menu', 'menu', 'menu'] as RemoteKey[],
  /** Another title playing or paused, and the owner tapped "Stop it and play": Back closes Plex's player. */
  stopPlayer: ['menu'] as RemoteKey[],
  /** This title paused, and the owner tapped "Continue": Play/Pause. */
  continuePaused: ['play_pause'] as RemoteKey[],
  /** The screen saver up (the box's power question says so): Back takes it away (item 4); Plex is opened again after. */
  dismissSaver: ['menu'] as RemoteKey[],
  /** From Home in the sidebar: Up to Search, Select opens it with its field in focus. */
  toSearch: ['up', 'select'] as RemoteKey[],
  /**
   * With the text in the field (the owner's photo on 0.9.281): below the letter row a row of filter chips (All, Films,
   * TV, …), then the results in two columns, the first result at the top of the left one. Down twice past the chips to
   * the results; the focus may land in either column, so Left three times (Left at the left edge does nothing); a
   * moment (`resultFocusMs`), then Select opens the result's page. One Down only (before 0.9.282) selected a chip.
   */
  toFirstResult: ['down', 'down', 'left', 'left', 'left'] as RemoteKey[],
  openResult: ['select'] as RemoteKey[],
  /**
   * On the title's page: the remote's Play/Pause, which starts the title from a tvOS page whatever has the focus (the
   * owner's photo on 0.9.283: Plex's page opens with the focus on the description, where Select opens a panel).
   */
  play: ['play_pause'] as RemoteKey[],
  /** Nothing plays a moment after Play: Plex asks Resume (first) or Play from the beginning (below it). */
  resumeKept: ['select'] as RemoteKey[],
  resumeFromStart: ['down', 'select'] as RemoteKey[],
  /** Another title playing: Back stops it. */
  stopOther: ['menu'] as RemoteKey[],
};
/**
 * Plex's own on-screen letter row on its tvOS search, the second way in when its field takes the text and shows none:
 * Left and Right along the row, Select types the key. The owner's photo (tvOS 27.2), left to right: [globe] [123]
 * [SPACE] a b c … z [delete], the focus on "a". Only SPACE and the letters are typed: "123" switches the row to digits,
 * whose layout is not known yet, so digits are left out (and counted). As data: one line to fix. `row[i]` is the key
 * i places right of SPACE.
 */
export const PLEX_LETTER_ROW = { row: ' abcdefghijklmnopqrstuvwxyz', start: 1, space: 0 as number | null, most: 30 };
/** The waits between those steps (ms); a test makes them short. */
export const SEARCH_WAITS = { keyGapMs: 700, fieldTries: 5, fieldGapMs: 700, textCheckMs: 600, rowGapMs: 200, resultsMs: 2500, resultFocusMs: 800, pageMs: 2000, resumeMs: 1500, playingCheckMs: 3000, verifyMs: 20_000, stopCheckMs: 6000 };

/** One tap of a key: down, then up (pyatv's single tap). Whether the box took it. */
async function pressOn(s: SealedSession, key: RemoteKey, limitMs: number, quiet = false): Promise<'answered' | 'refused' | 'no_answer' | 'closed'> {
  const n = REMOTE_KEYS[key];
  const down = await s.ask('_hidC', { _hBtS: 1, _hidC: n }, limitMs, true, `_hidC (${key}, down)`, { quiet });
  if (!down.ok && (down.why === 'closed' || down.why === 'garbage')) return 'closed';
  if (!down.ok && down.why === 'said_no') return 'refused';
  const up = await s.ask('_hidC', { _hBtS: 2, _hidC: n }, limitMs, true, `_hidC (${key}, up)`, { quiet });
  if (!up.ok && (up.why === 'closed' || up.why === 'garbage')) return 'closed';
  if (!down.ok || !up.ok) return !up.ok && up.why === 'said_no' ? 'refused' : 'no_answer';
  return 'answered';
}

/** Asks `ok` every half second until it says yes or `limitMs` is over: whether it did. */
async function until(ok: () => Promise<boolean>, limitMs: number): Promise<boolean> {
  const end = Date.now() + limitMs;
  for (;;) {
    if (await ok()) return true;
    if (Date.now() >= end) return false;
    await wait(Math.min(500, Math.max(1, end - Date.now())));
  }
}

/** The box says its screen saver is up (its power question's state 2). */
const saverUp = (a: Answer) => a.ok && dictOf(a.said._c)?.state === 2;
/**
 * Plex given time after its plain launch (a cold start longer), then the box asked whether it is awake. Whether its
 * last answer said the screen saver is up (item 4: on a cold start tvOS brought it up while Plex opened, and the keys
 * to Plex's search went to the screen saver instead).
 */
async function settlePlex(s: SealedSession, warm: boolean, limits: ActLimits, left: () => number, now: () => number, trace: Trace, before: string): Promise<boolean> {
  const ms = warm ? (limits.playSettleWarmMs ?? 2000) : (limits.playSettleColdMs ?? 6000);
  trace(`Plex was opened (${warm ? 'it was open a short while ago' : 'a cold start'}): settling ${+(ms / 1000).toFixed(1)} s before ${before}`);
  await wait(Math.min(ms, limits.until - now()));
  for (let n = 1; n <= 4; n++) {
    const label = `FetchAttentionState (before ${before}${n > 1 ? `, ${n}` : ''})`;
    const a = await s.ask('FetchAttentionState', {}, left(), true, label);
    if (powerOf(a, label, trace) === 'awake' || (!a.ok && (a.why === 'closed' || a.why === 'garbage'))) return saverUp(a);
    if (n < 4) await wait(Math.min(limits.pollMs, limits.until - now()));
  }
  return false;
}

/**
 * Play by Plex's Search (atv-search-1), once Plex was opened plain: the keys to Search, the title typed into its
 * field (Companion text input), the first result, Play (and Resume or from the beginning), then Plex's sessions
 * read for this box: the right title, another (stopped with Back), or nothing. Every step has its limit; the
 * trace says how far it went in fixed words and counts, never the title.
 */
async function playSearch(s: SealedSession, order: Extract<Order, { what: 'play' }>, sp: SearchPlay, out: Acted, limits: ActLimits, left: () => number, now: () => number, trace: Trace): Promise<void> {
  const w = { ...SEARCH_WAITS, ...(limits.searchWaits ?? {}) };
  const reached: string[] = ['launched'];
  const step = (word: string) => (reached.push(word), trace(`search: ${word}`));
  const end = (e: SearchEnd, more: { stopped?: boolean } = {}) => void (out.search = { end: e, reached, ...more });
  // The letter row's taps the box did not answer or refused: counted, never traced one by one (their keys in order
  // spell the title, and a box that acts on keys but answers late would add hundreds of lines to the report).
  const missed = { no_answer: 0, refused: 0 };
  const keys = async (list: RemoteKey[], what: string, gapMs = w.keyGapMs, quiet = false): Promise<boolean> => {
    for (const k of list) {
      // L-5: no key once the play is no longer live, whatever the connection still allows.
      if (!sp.live()) {
        trace(`search: the play is no longer going on: no more keys (${what})`);
        return false;
      }
      const r = await pressOn(s, k, left(), quiet);
      if (r === 'closed') {
        trace(`search: the connection closed while ${what}`);
        return false;
      }
      if (r !== 'answered' && quiet) missed[r]++;
      else if (r !== 'answered') trace(`search: the box ${r === 'refused' ? 'refused' : 'did not answer'} the key ${k} (${what})`);
      await wait(Math.min(gapMs, limits.until - now()));
    }
    return true;
  };
  /**
   * A clean Plex (Back out of whatever screen it was left on, and out of Plex; Plex opened again at its root), the
   * screen saver dismissed if the box says it is up, then Up and Select to the search: the focused field's session,
   * null when no field took the focus, or how the play ends.
   */
  const toSearchField = async (attempt: number): Promise<Buffer | null | SearchEnd> => {
    if (!(await keys(PLEX_SEARCH.toPlexHome, "back out of Plex's screens"))) return 'connection_lost';
    const reopen = async (label: string): Promise<SearchEnd | null> => {
      const again = await s.ask('_launchApp', { _bundleID: order.plexId }, left(), true, label);
      if (again.ok) return null;
      // Not opened again: the TV's home is in front, where Up and Select would open some other app. Nothing is pressed.
      trace('search: Plex was not opened again: nothing more is pressed');
      return again.why === 'closed' || again.why === 'garbage' ? 'connection_lost' : 'plex_not_reopened';
    };
    const failed = await reopen(attempt > 1 ? '_launchApp (Plex again, at its root, second try)' : '_launchApp (Plex again, at its root)');
    if (failed) return failed;
    if (attempt === 1) step('Plex opened again at its home');
    let saver = await settlePlex(s, true, limits, left, now, trace, 'the search, Plex opened again');
    // The screen saver takes the first key and nothing else: Back dismisses it (and, if Plex was in front after all,
    // leaves it for the TV's home), then Plex is opened again, at its root either way. Twice at most.
    for (let n = 1; saver && n <= 2; n++) {
      trace(`search: the box shows its screen saver: Back dismisses it, then Plex is opened again (${n})`);
      if (!(await keys(PLEX_SEARCH.dismissSaver, 'dismissing the screen saver'))) return 'connection_lost';
      const no = await reopen('_launchApp (Plex again, after the screen saver)');
      if (no) return no;
      saver = await settlePlex(s, true, limits, left, now, trace, 'the search, after the screen saver');
    }
    if (saver) {
      trace('search: the screen saver is still up: nothing more is pressed');
      return 'search_not_open';
    }
    if (!(await keys(PLEX_SEARCH.toSearch, 'reaching the search'))) return 'connection_lost';
    // The field: the box says which text session has the focus; none means Plex's search did not open.
    let found: Buffer | null = null;
    for (let n = 1; n <= w.fieldTries && !found; n++) {
      if (n > 1) await wait(Math.min(w.fieldGapMs, limits.until - now()));
      await s.ask('_tiStop', {}, left(), true, `_tiStop (${n})`);
      const a = await s.ask('_tiStart', {}, left(), true, `_tiStart (${n})`);
      if (!a.ok && (a.why === 'closed' || a.why === 'garbage')) return 'connection_lost';
      const tiD = a.ok ? (dictOf(a.said._c) ?? {})._tiD : undefined;
      if (Buffer.isBuffer(tiD)) {
        found = rtiSession(tiD);
        trace(found ? `a text field has the focus (try ${n})` : `the box named a text field in a form not read here (try ${n})`);
        // L-1: never a secure field, never another app's: else nothing is typed. The owner's box (atv-search-2) names its
        // app under no key read here: its archive's key names are traced (never a value), and a field that names no app
        // is Plex's when this very order opened Plex a moment ago.
        if (found) {
          trace(`the field's archive: keys ${rtiKeyNames(tiD)}`);
          const f = rtiField(tiD);
          const whose = f.secure ? 'a secure field' : f.apps.length && !f.apps.some(isPlexId) ? "not Plex's" : null;
          if (whose) {
            trace(`search: the focused field is ${whose}: nothing is typed`);
            return 'search_not_open';
          }
          if (!f.apps.length) trace('search: the field names no app; Plex was opened by this order: typing into it');
        }
      } else if (a.ok) trace(`no text field has the focus (try ${n})`);
    }
    return found;
  };
  await settlePlex(s, order.warm, limits, left, now, trace, 'the search');
  // L-3: a key into a player pauses or changes what plays. Something on this box (playing or paused) stops the order
  // here, unless the owner tapped what to do with it: "Stop it and play" (another title) or "Continue" (this one).
  const there = await sp.busy();
  const take = sp.takeOver === 'replace' ? (there?.item === 'this' ? 'continue' : 'stop') : sp.takeOver;
  if (there?.item === 'this' && there.state === 'playing') {
    out.seen = 'this';
    step('this title was already playing');
    return end('play_sent');
  }
  if (there?.item === 'this' && there.state === 'paused' && take !== 'stop') {
    if (take !== 'continue') {
      trace('search: this title is paused on this box: nothing is pressed');
      return end('box_paused_same');
    }
    if (!(await keys(PLEX_SEARCH.continuePaused, 'continuing this title'))) return end('connection_lost');
    const going = await until(async () => (await sp.busy())?.state === 'playing', Math.min(w.verifyMs, limits.until - now()));
    out.seen = going ? 'this' : 'none';
    step(going ? 'continued: the right title plays' : 'continued: it did not play');
    return end('play_sent');
  }
  if (there) {
    if (take !== 'stop') {
      trace(`search: ${there.item === 'this' ? 'this title' : 'another title'} is ${there.state} on this box: nothing is pressed`);
      return end('box_playing');
    }
    // The owner's tap: Back closes Plex's player; Plex's sessions say whether it did (a second Back once, if not).
    let stopped = false;
    for (let n = 1; n <= 2 && !stopped; n++) {
      if (!(await keys(PLEX_SEARCH.stopPlayer, 'stopping what is on the box'))) return end('connection_lost');
      stopped = await until(async () => (await sp.busy()) === null, Math.min(w.stopCheckMs, limits.until - now()));
    }
    if (!stopped) {
      trace('search: what was on the box did not stop: nothing more is pressed');
      return end('not_stopped');
    }
    step('what was on the box was stopped');
  }
  // Plex's search with its field in focus: a clean Plex, the screen saver dismissed, Up and Select. Tried a second
  // time by itself when the field did not open (item 4: the first try of a cold start failed, the second worked).
  let session: Buffer | null = null;
  for (let attempt = 1; attempt <= 2 && !session; attempt++) {
    if (attempt > 1) trace("search: Plex's search field did not open: trying once more from a clean Plex");
    const got = await toSearchField(attempt);
    if (typeof got === 'string') return end(got);
    session = got;
  }
  if (!session) {
    trace("search: Plex's search field did not open: nothing more is sent");
    return end('search_not_open');
  }
  step('search opened');
  // The field may keep the last search: it is cleared before the title goes in, and must then show the title alone.
  const send = (label: string) => s.tell('_tiC', { _tiV: 1, _tiD: rtiClear(session!) }, `_tiC (clear${label})`) && s.tell('_tiC', { _tiV: 1, _tiD: rtiInsert(session!, sp.text) }, `_tiC (text${label})`);
  const readBack = async (label: string): Promise<string> => {
    await wait(Math.min(w.textCheckMs, limits.until - now()));
    await s.ask('_tiStop', {}, left(), true, `_tiStop (reading back${label})`);
    const back = await s.ask('_tiStart', {}, left(), true, `_tiStart (reading back${label})`);
    const backD = back.ok ? (dictOf(back.said._c) ?? {})._tiD : undefined;
    return ((Buffer.isBuffer(backD) ? rtiText(backD) : null) ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  };
  const wanted = sp.text.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!send('')) return end('connection_lost');
  step(`text sent (${[...sp.text].length} letters)`);
  // Does the field show the title, and nothing else? Read back as pyatv reads it; none of it: Plex's own letter row.
  let shown = await readBack('');
  if (shown && shown !== wanted) {
    trace(`search: the field shows other text than the title (${[...shown].length} letters): cleared and sent again`);
    if (!send(', again')) return end('connection_lost');
    shown = await readBack(', again');
    if (shown && shown !== wanted) {
      trace(`search: the field still shows other text than the title (${[...shown].length} letters): nothing more is sent`);
      return end('search_not_open');
    }
  }
  if (shown === wanted) trace('search: the field shows the title alone');
  else {
    trace('search: the field shows nothing of the text: typing with the letter row instead');
    const r = PLEX_LETTER_ROW;
    let pos = r.start;
    let typed = 0;
    let skipped = 0;
    const sum = () => trace(`search: letter row: ${typed} letters typed, ${skipped} left out; ${missed.no_answer} taps not answered, ${missed.refused} refused`);
    // No letter a to z (a title of digits only, or in Hebrew): not a tap, not even a space. The first result would be
    // whatever Plex shows for an empty search, and Play would start it on the TV until the check pressed Back.
    const none = !/[a-z]/.test(sp.text.toLowerCase());
    for (const ch of none ? '' : sp.text.toLowerCase()) {
      const at = ch === ' ' ? r.space : /^[a-z0-9]$/.test(ch) ? r.row.indexOf(ch) : -1;
      // A digit is not in the row (the row's "123" key switches to the digits, not mapped yet): left out.
      if (at === null || at < 0 || typed >= r.most) {
        skipped++;
        continue;
      }
      const moves: RemoteKey[] = Array.from({ length: Math.abs(at - pos) }, () => (at > pos ? 'right' : 'left'));
      if (!(await keys([...moves, 'select'], 'typing on the letter row', w.rowGapMs, true))) return (sum(), end('connection_lost'));
      pos = at;
      typed++;
    }
    if (none) skipped = [...sp.text].length;
    sum();
    step(`letters typed on the row (${typed})`);
    if (none) {
      trace('search: nothing of the title could be typed: no result is picked');
      return end('not_typed');
    }
  }
  await wait(Math.min(w.resultsMs, limits.until - now()));
  if (!(await keys(PLEX_SEARCH.toFirstResult, 'reaching the first result'))) return end('connection_lost');
  await wait(Math.min(w.resultFocusMs, limits.until - now()));
  if (!(await keys(PLEX_SEARCH.openResult, 'opening the first result'))) return end('connection_lost');
  step('picked the first result');
  if (sp.episode) {
    trace("search: an episode: the show's page is open; the episode is chosen with the remote (step 2)");
    return end('show_open');
  }
  await wait(Math.min(w.pageMs, limits.until - now()));
  if (!(await keys(PLEX_SEARCH.play, 'pressing Play/Pause'))) return end('connection_lost');
  // M-1: Plex's question (Resume / Play from the beginning) is never guessed: a moment after Play, Plex's sessions
  // for this box; something plays or loads: nothing is pressed (a key would pause it); nothing: the question is up.
  await wait(Math.min(w.resumeMs, limits.until - now()));
  const started = await sp.watch(Math.min(w.playingCheckMs, Math.max(0, limits.until - now())));
  let answered = 'it started at once';
  if (started === 'none') {
    if (!(await keys(sp.fromStart ? PLEX_SEARCH.resumeFromStart : PLEX_SEARCH.resumeKept, sp.fromStart ? 'choosing from the beginning' : 'choosing resume'))) return end('connection_lost');
    answered = sp.fromStart ? 'from the beginning' : 'resume';
  }
  step(`play sent (${answered})`);
  const seen = await sp.watch(Math.min(w.verifyMs, Math.max(0, limits.until - now())));
  out.seen = seen;
  step(`verified: ${seen === 'this' ? 'the right title' : seen === 'other' ? 'another title' : 'nothing playing'}`);
  if (seen !== 'other') return end('play_sent');
  // Another title started: Back stops it, and the sessions are read again to say whether it did.
  await keys(PLEX_SEARCH.stopOther, 'stopping the other title');
  const after = await sp.watch(Math.min(w.stopCheckMs, Math.max(0, limits.until - now())));
  const stopped = after !== 'other';
  step(stopped ? 'the other title was stopped' : 'the other title still plays');
  return end('play_sent', { stopped });
}

/**
 * One order on a connection that pair-verify just proved: the session, the power question, the order, and then the
 * power question every `pollMs` until the box says the wanted state (`polls` times at most), and the session stopped.
 * Nothing but the order's own key or launch is ever sent. Never throws for the box's sake; an order of a kind not
 * known here is refused before anything is sent.
 */
export async function actBox(link: CompanionLink, keys: LinkKeys, who: Asker, order: Order, limits: ActLimits, rawTrace: Trace, now: () => number = () => Date.now()): Promise<Acted> {
  if (order.what !== 'wake' && order.what !== 'sleep' && order.what !== 'plex' && order.what !== 'play') throw new Error('not an order');
  const trace: Trace = (line) => rawTrace(fitLine(line));
  const s = new SealedSession(link, keys, trace, now);
  const left = () => Math.min(limits.stepMs, limits.until - now());
  const session = await openSession(s, who, left, trace);
  await powerReady(s, left);
  const out: Acted = { what: order.what, sent: 'no_answer', before: powerOf(await s.ask('FetchAttentionState', {}, left()), 'FetchAttentionState', trace), after: 'unknown' };
  let sent: Answer | null = null;
  if (order.what === 'plex' || order.what === 'play') {
    // A sleeping box refused the launch (Nov 17, 09:00) and an awake one took it (09:14): so a box that is not
    // awake, or did not say, is woken first with the wake key alone, exactly as Wake sends it, and given time.
    if (out.before !== 'awake') {
      const woke = await s.ask('_hidC', { _hBtS: 2, _hidC: KEYS.wake }, left(), true, '_hidC (wake, before Plex)');
      out.wokeFirst = woke.ok;
      trace(woke.ok ? 'the box was not awake: woken first' : 'the box was not awake and did not take the wake key: Plex is opened all the same');
      if (woke.ok) await settle(s, limits, left, now, trace, 'wake');
    }
    // The list first: pyatv notes that a launch may fail after a reboot of the box until the list was asked; and the
    // box is opened only on an id it lists in this very session (the kept one may be gone).
    const list = await s.ask('FetchLaunchableApplicationsEvent', {}, left(), false);
    const apps = list.ok ? dictOf(list.said._c) : null;
    if (!apps) {
      trace('the list of apps did not come: Plex was not opened');
      out.sent = 'not_confirmed';
    } else if (!isPlexId(order.plexId)) {
      // Whatever was kept, only an id that is Plex's is ever opened (it is checked here, right before, too).
      trace("the kept bundle id is not one of Plex's: nothing was opened");
      out.sent = 'not_listed';
    } else if (!Object.keys(apps).includes(order.plexId)) {
      trace('Plex is not listed now: it was not opened');
      out.sent = 'not_listed';
    } else {
      // The profile chosen for Plex first (slice 3): tvOS may show its "who is watching" screen after waking, and
      // Plex opens behind it. Whatever becomes of the switch, Plex is opened after it.
      out.profile = order.profile ? await switchProfile(s, order.profile, left, trace) : 'none';
      const switched = out.profile === 'switched';
      if (switched) await settle(s, limits, left, now, trace);
      // Open Plex, and Play too: Plex plain first (a link fired during Plex's cold start opened its home, or another film).
      trace(`Plex is listed now: opening it by its bundle id (${order.plexId})`);
      sent = await launch(s, order.plexId, switched, limits, left, now, trace);
      // Play: by Plex's own Search when the order carries it (the links did not open the right item), else one link.
      if (order.what === 'play' && sent.ok) await (order.search ? playSearch(s, order, order.search, out, limits, left, now, trace) : playLink(s, order, out, limits, left, now, trace));
      if (switched && sent && !sent.ok && sent.why === 'said_no' && sent.domain === APP_SERVICE) {
        trace('the profile was switched; the box did not take the request to open Plex (Plex may already be open)');
        out.sent = 'not_taken_after_switch';
        sent = null;
      }
    }
  } else sent = await s.ask('_hidC', { _hBtS: 2, _hidC: KEYS[order.what] }, left(), true, `_hidC (${order.what})`);
  if (sent) out.sent = sent.ok ? 'answered' : sent.why === 'said_no' ? 'refused' : 'no_answer';
  const tookIt = out.sent === 'answered' || out.sent === 'not_taken_after_switch';
  // Then what the box says of its power: until it says the wanted state when it took the order; once otherwise.
  const wanted: Power = order.what === 'sleep' ? 'asleep' : 'awake';
  const times = tookIt ? limits.polls : 1;
  for (let n = 1; n <= times; n++) {
    if (tookIt) await new Promise((r) => setTimeout(r, Math.max(0, Math.min(limits.pollMs, limits.until - now()))));
    const label = `FetchAttentionState (after the order, ${n})`;
    const a = await s.ask('FetchAttentionState', {}, left(), true, label);
    out.after = powerOf(a, label, trace);
    if (!a.ok || out.after === wanted) break;
    if (n === times && times > 1) trace(`the box did not say the wanted state within ${times} askings`);
  }
  await closeSession(s, session, left, trace, out.profile === 'switched');
  s.notes().forEach(trace);
  return out;
}

/**
 * The remote's keys (P7-6), as pyatv's Companion protocol numbers them (`HidCommand` in protocols/companion/api.py,
 * read in its source): select is the remote's OK, menu its Back, home its TV button.
 */
export const REMOTE_KEYS = { up: 1, down: 2, left: 3, right: 4, select: 6, menu: 5, home: 7, play_pause: 14, volume_up: 8, volume_down: 9 } as const;
export type RemoteKey = keyof typeof REMOTE_KEYS;
export const isRemoteKey = (k: unknown): k is RemoteKey => typeof k === 'string' && Object.prototype.hasOwnProperty.call(REMOTE_KEYS, k);
/**
 * The remote's session on one connection that pair-verify proved: opened as every session is (`_systemInfo`, the
 * remote services' session, `TVRCSessionStart`), then a key per tap, and the session stopped at its close. A tap is
 * the button down and then up, as pyatv's `_press_button` sends a single tap; never a hold, never a repeat.
 */
export class RemoteSession {
  private constructor(
    private s: SealedSession,
    private session: Session | null,
    private trace: Trace,
  ) {}
  static async open(link: CompanionLink, keys: LinkKeys, who: Asker, limits: { stepMs: number; until: number }, rawTrace: Trace, now: () => number = () => Date.now()): Promise<RemoteSession> {
    const trace: Trace = (line) => rawTrace(fitLine(line));
    const s = new SealedSession(link, keys, trace, now);
    const left = () => Math.min(limits.stepMs, limits.until - now());
    const session = await openSession(s, who, left, trace);
    await powerReady(s, left);
    return new RemoteSession(s, session, trace);
  }
  /**
   * One tap of one key. What the box did with it: took it, refused it, said nothing, or the connection is over. A
   * press the box refused holds nothing down; one it did not answer may have been taken, so it is let go of all the
   * same (the key could stay held on the box).
   */
  async press(key: RemoteKey, limitMs: number): Promise<'answered' | 'refused' | 'no_answer' | 'closed'> {
    return pressOn(this.s, key, limitMs);
  }
  /** The session stopped (`limitMs` at most); what came unasked is noted. The caller closes the connection. */
  async close(limitMs: number): Promise<void> {
    const until = Date.now() + limitMs;
    await closeSession(this.s, this.session, () => Math.max(0, until - Date.now()), this.trace);
    this.s.notes().forEach(this.trace);
  }
}

/**
 * The page's power read (P3): the session as every session opens, the power question once, and the session
 * stopped. No key, no switch, no launch: nothing on the box is changed by it.
 */
export async function readPower(link: CompanionLink, keys: LinkKeys, who: Asker, limits: { stepMs: number; until: number }, rawTrace: Trace, now: () => number = () => Date.now()): Promise<Power> {
  const trace: Trace = (line) => rawTrace(fitLine(line));
  const s = new SealedSession(link, keys, trace, now);
  const left = () => Math.min(limits.stepMs, limits.until - now());
  const session = await openSession(s, who, left, trace);
  await powerReady(s, left);
  const power = powerOf(await s.ask('FetchAttentionState', {}, left()), 'FetchAttentionState', trace);
  await closeSession(s, session, left, trace);
  s.notes().forEach(trace);
  return power;
}
