// A stand-in Apple TV for the tests: a small TCP server on this machine that speaks the box's side of pair-setup
// and pair-verify with a fixed code. It is written apart from Core's own code on purpose: its frames, its OPACK,
// its TLV8, its SRP (the box's formulas) and its use of Node's crypto are all its own lines, so that a slip in
// Core's reading or writing of bytes shows up as the two not understanding each other. (Both are still written
// from the same description of the protocol by the same hand: they prove that the two halves agree, not that a
// real box agrees.)
//
// Every name and number in it is made up. Nothing here ever leaves this machine: it listens on 127.0.0.1 only.
import crypto from 'node:crypto';
import net from 'node:net';
import { plistRead, plistWrite, PlistUid, type Plist } from '../src/tv/airplay/bplist.ts';

type Step = 'M1' | 'M3' | 'M5' | 'V1' | 'V3';
export interface Script {
  /** The code "on the screen". */
  pin: string;
  /** Close the connection as soon as this message arrives; `connect`: as soon as somebody connects. */
  closeAt?: Step | 'connect';
  /** Never answer this message. */
  silentAt?: Step;
  /** Wait this long before every answer. */
  slowMs?: number;
  /** Answer this message with bytes that are no OPACK. */
  garbageAt?: Step;
  /** Answer this message with a frame that says it is 16 MB long. */
  oversizeAt?: Step;
  /** Answer this message with a "no": the error's number, and the seconds to wait when given. */
  errorAt?: { step: Step; code: number; backOff?: number };
  /** Send a proof in M4 that is not the right one (something that did not know the code). */
  badProof?: boolean;
  /** Sign M6 with another key than the one sent in it. */
  badSignature?: boolean;
  /** Before each answer: a keep-alive frame and an event nobody asked for. */
  chatter?: boolean;
  /** Before the first answer: this many frames nobody asked for (empty keep-alives, or frames of `floodType`). */
  flood?: number;
  floodType?: number;
  /** Pair-verify: the box no longer knows who asks (it was reset). */
  forgot?: boolean;
  /** Pair-verify: answer as another box (another long-term key). */
  impostor?: boolean;
  /** Write the answer one byte at a time. */
  trickle?: boolean;

  // --- the sealed session after pair-verify (the requests are named as the client names them) ---
  /** What the box says of itself when asked whether it is awake: 1 asleep, 2 screen saver, 3 awake. */
  power?: number;
  /** Asleep at the first asking, awake from the second on: a box that wakes when somebody talks to it. */
  wakes?: boolean;
  /** The apps on the box: bundle id → shown name. */
  apps?: Record<string, string>;
  /** Requests that get no answer at all. */
  quietTo?: string[];
  /** Close the connection when this request arrives. */
  closeOn?: string;
  /** Requests the box refuses: the number it gives (and a text of its own beside it). */
  noTo?: Record<string, number>;
  /** Requests answered with content of the wrong kind (a text where a dictionary or a number belongs). */
  oddTo?: string[];
  /** Seal every answer with the wrong count (as a box out of step would). */
  wrongNonce?: boolean;
  /**
   * Plex's search field (atv-search-1): when a text field has the focus. `after_keys`: once this many key taps came
   * (`fieldAfterTaps` when given; else once Up and Select came at Plex's root); `never`: no field ever; `always`: from the start.
   */
  textField?: 'after_keys' | 'never' | 'always';
  fieldAfterTaps?: number;
  /** The focused field's app as its archive names it (default Plex's), and whether it is a secure (password) field. */
  fieldApp?: string | null;
  /** The field takes `_tiC` and shows nothing (Plex's own letter row is its way in): its text stays empty. */
  textIgnored?: boolean;
  fieldSecure?: boolean;
  /**
   * Plex's search below its letter row (the owner's photo on 0.9.281): a row of filter chips (All, Films, TV, …), then
   * the results in two columns. The column the focus lands in when Down reaches the results (default the left, 0).
   */
  resultsColumn?: 0 | 1;
  /**
   * A title's page (the owner's photo on 0.9.283): the focus on the description, where Select opens the full
   * description in a panel; the remote's Play/Pause starts the title. `asksResume`: Plex asks Resume (first) or Play
   * from the beginning before it starts it.
   */
  asksResume?: boolean;
  /**
   * Plex as the order finds it (atv-busy): this many screens deep below its root (a title's page, a show; default 0:
   * Home); Back goes up one, and at the root leaves Plex to the TV's home, from where Plex opens again at its root.
   */
  plexDepth?: number;
  /** Plex's player on the screen with a title (its key in Plex), playing or paused: Back closes it, Play/Pause toggles. */
  player?: { key: string; state: 'playing' | 'paused' };
  /** Back does not close the player. */
  playerStays?: boolean;
  /** Opening Plex a second time is refused. */
  relaunchRefused?: boolean;
  /**
   * The screen saver comes up as Plex is opened for the Nth time (item 4: on a cold start tvOS brought it up while
   * Plex opened): the power question says 2, and the next key only takes it away (it reaches nothing else).
   */
  saverAtLaunch?: number;
  /** The screen saver comes up at every opening of Plex (it never goes for good). */
  saverAlways?: boolean;
  /** The search field keeps this text from the last search; `clearIgnored`: a clear leaves it. */
  fieldOld?: string;
  clearIgnored?: boolean;
  /** Before each answer: an event of a known name and one of an unknown name, and an answer nobody asked for. */
  talkative?: boolean;
  /** Write texts that came before as "the same as before" references. */
  refs?: boolean;
  /** Wait this long before each answer of the session. */
  sessionSlowMs?: number;
  /**
   * Like the owner's real boxes of Nov 17: every request but `_systemInfo` is refused with "not handled" (number
   * 58822, the word RPErrorDomain) until `_sessionStart` came on this connection.
   */
  needsSession?: boolean;
  /** The questions are refused with "not handled" always, also after `_sessionStart` (which is itself accepted). */
  refusesQuestions?: boolean;
  /** Everything but `_systemInfo` is refused, `_sessionStart` too. */
  refusesAll?: boolean;
  /** The word a refusal carries in `_ed` (a real box: "RPErrorDomain"). */
  refusalWord?: string;
  /** `_systemInfo` is answered with this many keys of twenty letters each (a real box answers with a long list). */
  infoKeys?: number;
  /** The box's half of the session id, as it answers `_sessionStart` (a real box: a number; how large, and in which form, not known). */
  boxSid?: number | bigint | null;
  /** `_sessionStart` is refused ("not handled"); the questions are answered all the same, as the AppleTV11,1 did. */
  refuseSession?: boolean;
  /** `_sessionStop` is refused as one real box refused it: 58809, RPErrorDomain, "Session not found". */
  stopRefused?: boolean;
  /** The text of a refusal of `_sessionStop` (default "Session not found"). */
  stopMessage?: string;

  // --- the orders of slice 2 ---
  /** The box takes the wake and sleep keys and `_launchApp`, but its power does not change. */
  staysAsleep?: boolean;
  /** Its power changes only this long after the order. */
  changesAfterMs?: number;
  /** Wake, sleep and `_launchApp` are refused ("not handled"). */
  refusesOrders?: boolean;

  // --- slice 3: the user accounts, and how the box finds a session to stop ---
  /** The box's user accounts (id → name), as `FetchUserAccountsEvent` answers them; null: that request is refused. */
  accounts?: Record<string, string> | null;
  /** `SwitchUserAccountEvent` is refused. */
  refusesSwitch?: boolean;
  /** What the answer to `SwitchUserAccountEvent` carries in its content. */
  switchExtra?: Record<string, string>;
  /**
   * Which id finds the session at `_sessionStop` (not known for a real box: the open implementation sends the
   * box's half high and ours low): `pyatv` that one, `swapped` ours high and the box's low, `theirs` / `ours` one
   * half alone, `none` no id at all.
   */
  stopRule?: 'pyatv' | 'swapped' | 'theirs' | 'ours' | 'none';

  // --- slice 3, pass 2: an AppleTV11,1 after an answered switch (report of Nov 17, 09:00) ---
  /** After an answered switch the box says it is asleep (1) to this many power questions, then awake. */
  switchSettles?: number;
  /**
   * The first this many `_launchApp` are refused as the box refused it: `_ec` 1, the word
   * FBSOpenApplicationServiceErrorDomain, and an `_eu` dictionary of the box's own.
   */
  launchRefusals?: number;
  /** What the refusal of `_launchApp` carries in `_eu` (default: a code word and a long reason). */
  launchEu?: { [key: string]: Plain };
  /** An answered switch replaces the remote session: the stop then finds it by our half alone. */
  switchReplacesSession?: boolean;
  /** The loopback address the stand-in listens on (two boxes at two addresses). */
  listenOn?: string;
  /**
   * The links `_launchApp {_urlS}` opens: those that start with one of these. Any other link is refused as a box
   * refuses an app it cannot open (`_ec` 1, FBSOpenApplicationServiceErrorDomain). Default: none.
   */
  opensLinks?: string[];
}

const N = BigInt(`0x${crypto.getDiffieHellman('modp15').getPrime().toString('hex')}`);
const G = 5n;
const sha = (...parts: Buffer[]) => parts.reduce((h, p) => h.update(p), crypto.createHash('sha512')).digest();
const num = (b: Buffer) => BigInt(`0x${b.toString('hex') || '0'}`);
const bytes = (n: bigint, pad = 0) => {
  const h = n.toString(16);
  const b = Buffer.from(h.length % 2 ? `0${h}` : h, 'hex');
  return b.length < pad ? Buffer.concat([Buffer.alloc(pad - b.length), b]) : b;
};
const pow = (b: bigint, e: bigint) => {
  let r = 1n;
  for (b %= N; e > 0n; e >>= 1n, b = (b * b) % N) if (e & 1n) r = (r * b) % N;
  return r;
};
const hkdf = (salt: string, info: string, secret: Buffer) => Buffer.from(crypto.hkdfSync('sha512', secret, salt, info, 32));
const nonce = (name: string) => Buffer.concat([Buffer.alloc(4), Buffer.from(name)]);
const lock = (key: Buffer, name: string, plain: Buffer) => {
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce(name), { authTagLength: 16 });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
};
const unlock = (key: Buffer, name: string, sealed: Buffer) => {
  const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce(name), { authTagLength: 16 });
  d.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
};
const edKey = (seed: Buffer) => crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
const edPub = (seed: Buffer) => Buffer.from(crypto.createPublicKey(edKey(seed)).export({ format: 'der', type: 'spki' })).subarray(-32);
const edCheck = (pub: Buffer, msg: Buffer, sig: Buffer) => crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' }), sig);

/** TLV8, the stand-in's own. */
function tlv(items: [number, Buffer][]): Buffer {
  const out: number[] = [];
  for (const [tag, value] of items) {
    let rest = value;
    do {
      const piece = rest.subarray(0, 255);
      out.push(tag, piece.length, ...piece);
      rest = rest.subarray(255);
    } while (rest.length);
  }
  return Buffer.from(out);
}
function untlv(data: Buffer): Record<number, Buffer> {
  const out: Record<number, Buffer> = {};
  for (let i = 0; i + 1 < data.length; i += 2 + data[i + 1]) out[data[i]] = Buffer.concat([out[data[i]] ?? Buffer.alloc(0), data.subarray(i + 2, i + 2 + data[i + 1])]);
  return out;
}
/** A dictionary of the few kinds the client sends: text keys; bytes, small numbers and numbers of 1 to 4 bytes. */
function readDict(b: Buffer): Record<string, Buffer | number> {
  if ((b[0] & 0xf0) !== 0xe0) throw new Error('not a dictionary');
  const out: Record<string, Buffer | number> = {};
  let i = 1;
  const one = (): string | Buffer | number => {
    const t = b[i++];
    if (t >= 0x40 && t <= 0x60) return b.toString('utf8', i, (i += t - 0x40));
    if (t >= 0x70 && t <= 0x90) return b.subarray(i, (i += t - 0x70));
    if (t === 0x91) return b.subarray(i + 1, (i += 1 + b[i]));
    if (t === 0x92) return b.subarray(i + 2, (i += 2 + b.readUInt16LE(i)));
    if (t >= 0x08 && t <= 0x2f) return t - 8;
    if (t >= 0x30 && t <= 0x32) {
      const size = 1 << (t - 0x30);
      i += size;
      return b.readUIntLE(i - size, size);
    }
    throw new Error(`a kind the stand-in does not read: ${t}`);
  };
  for (let n = b[0] & 0xf; n > 0; n--) {
    const k = one();
    out[String(k)] = one() as Buffer | number;
  }
  if (i !== b.length) throw new Error('bytes left over');
  return out;
}
/** A value of the kinds the client's requests hold: dictionaries inside dictionaries, texts, bytes, numbers of 1 to 4 bytes. */
type Plain = string | number | bigint | Buffer | { [key: string]: Plain };
function readAny(b: Buffer): Plain {
  let i = 0;
  const one = (): Plain => {
    const t = b[i++];
    if (t >= 0x40 && t <= 0x60) return b.toString('utf8', i, (i += t - 0x40));
    if (t === 0x61) return b.toString('utf8', i + 1, (i += 1 + b[i]));
    if (t >= 0x70 && t <= 0x90) return b.subarray(i, (i += t - 0x70));
    if (t === 0x91) return b.subarray(i + 1, (i += 1 + b[i]));
    if (t === 0x92) return b.subarray(i + 2, (i += 2 + b.readUInt16LE(i)));
    if (t >= 0x08 && t <= 0x2f) return t - 8;
    if (t >= 0x30 && t <= 0x32) {
      const size = 1 << (t - 0x30);
      i += size;
      return b.readUIntLE(i - size, size);
    }
    // A number of eight bytes (the id of a session): kept exactly, as its digits.
    if (t === 0x33) return `number ${b.readBigUInt64LE((i += 8) - 8)}`;
    if ((t & 0xf0) === 0xe0 && t !== 0xef) {
      const d: { [key: string]: Plain } = {};
      for (let n = t & 0xf; n > 0; n--) {
        const k = String(one());
        d[k] = one();
      }
      return d;
    }
    throw new Error(`a kind the stand-in does not read: ${t}`);
  };
  const v = one();
  if (i !== b.length) throw new Error('bytes left over');
  return v;
}
/** The same kinds written, the stand-in's own way; with `refs`, a value written before is named by its place. */
function writeAny(v: Plain, refs: boolean): Buffer {
  const seen: string[] = [];
  const le = (n: number, size: number) => Buffer.from(Array.from({ length: size }, (_, k) => (n >> (8 * k)) & 0xff));
  const one = (x: Plain): Buffer => {
    if (typeof x === 'object' && !Buffer.isBuffer(x)) {
      const entries = Object.entries(x);
      const inside = Buffer.concat(entries.flatMap(([k, y]) => [one(k), one(y)]));
      return entries.length < 15 ? Buffer.concat([Buffer.from([0xe0 + entries.length]), inside]) : Buffer.concat([Buffer.from([0xef]), inside, Buffer.from([0x03])]);
    }
    let out: Buffer;
    if (typeof x === 'bigint') out = Buffer.concat([Buffer.from([0x33]), Buffer.from(Array.from({ length: 8 }, (_, k) => Number((x >> BigInt(8 * k)) & 0xffn)))]);
    else if (typeof x === 'number') out = x < 40 ? Buffer.from([8 + x]) : x <= 0xff ? Buffer.from([0x30, x]) : x <= 0xffff ? Buffer.concat([Buffer.from([0x31]), le(x, 2)]) : Buffer.concat([Buffer.from([0x32]), le(x, 4)]);
    else {
      const raw = typeof x === 'string' ? Buffer.from(x) : x;
      const base = typeof x === 'string' ? 0x40 : 0x70;
      out =
        raw.length <= 0x20
          ? Buffer.concat([Buffer.from([base + raw.length]), raw])
          : raw.length <= 0xff
            ? Buffer.concat([Buffer.from([typeof x === 'string' ? 0x61 : 0x91, raw.length]), raw])
            : Buffer.concat([Buffer.from([typeof x === 'string' ? 0x62 : 0x92]), le(raw.length, 2), raw]);
      if (raw.length > 0xffff) throw new Error('too long for the stand-in');
    }
    if (out.length < 2) return out;
    // Every value of two bytes or more has a place in the order it first came, used or not.
    const name = `${typeof x === 'number' || typeof x === 'bigint' ? 'n' : typeof x === 'string' ? 's' : 'b'}${typeof x === 'number' || typeof x === 'bigint' ? String(x) : Buffer.from(x as string | Buffer).toString('latin1')}`;
    const place = seen.indexOf(name);
    if (place < 0) return seen.push(name), out;
    if (!refs) return out;
    return place <= 0x20 ? Buffer.from([0xa0 + place]) : place <= 0xff ? Buffer.from([0xc1, place]) : Buffer.concat([Buffer.from([0xc2]), le(place, 2)]);
  };
  return one(v);
}

/**
 * What a box's `_tiStart` names: an archive with `$top.sessionUUID` (the field's session, plain 16 bytes, as pyatv
 * reads it) and the field's text so far. Written with Core's plist writer (checked against Python's apart).
 */
function fieldArchive(session: Buffer, app: string | null, secure: boolean, text = ''): Buffer {
  const U = (n: number) => new PlistUid(n);
  // The document's traits as tvOS writes them: the app's bundle id and the field's input traits.
  const traits = { ...(app ? { appId: U(6), bundleId: U(6) } : {}), textInputTraits: U(7) };
  return plistWrite({ $version: 100000, $archiver: 'RTIKeyedArchiver', $top: { sessionUUID: U(1), documentState: U(2), documentTraits: U(5) }, $objects: ['$null', session, { docSt: U(3) }, { contextBeforeInput: U(4) }, text, traits, app ?? '$null', { secureTextEntry: secure, keyboardType: 0 }] });
}
/** An RTITextOperations archive as the box reads it: its session, and the text inserted or a clear. */
function readOperation(tiD: Buffer): { session: Buffer; insert: string | null; clear: boolean } | null {
  try {
    const p = plistRead(tiD) as { $top: { textOperations: PlistUid }; $objects: Plist[] };
    const o = p.$objects;
    const at = (v: Plist | undefined) => (v instanceof PlistUid ? o[v.n] : v);
    const ops = at(p.$top.textOperations) as Record<string, Plist>;
    const uuid = at((at(ops.targetSessionUUID) as Record<string, Plist>)['NS.uuidbytes']);
    const out = at(ops.keyboardOutput) as Record<string, Plist>;
    const text = at(out.insertionText);
    return Buffer.isBuffer(uuid) ? { session: uuid, insert: typeof text === 'string' ? text : null, clear: at(ops.textToAssert) === '' } : null;
  } catch {
    return null;
  }
}
/** { "_pd": <bytes> } and, when asked, "_pwTy": 1 after it. */
function writeDict(pd: Buffer, pwTy: boolean): Buffer {
  const data = pd.length <= 0x20 ? Buffer.concat([Buffer.from([0x70 + pd.length]), pd]) : pd.length <= 0xff ? Buffer.concat([Buffer.from([0x91, pd.length]), pd]) : Buffer.concat([Buffer.from([0x92, pd.length & 0xff, pd.length >> 8]), pd]);
  return Buffer.concat([Buffer.from([pwTy ? 0xe2 : 0xe1, 0x43]), Buffer.from('_pd'), data, ...(pwTy ? [Buffer.from([0x45]), Buffer.from('_pwTy'), Buffer.from([0x09])] : [])]);
}
/** What one connection remembers between its messages. */
interface Mem {
  salt?: Buffer;
  b?: bigint;
  B?: bigint;
  v?: bigint;
  K?: Buffer;
  shared?: Buffer;
  verifyKey?: Buffer;
  mine?: Buffer;
  theirs?: Buffer;
  flooded?: boolean;
  /** The sealed session: the two keys and how many frames went each way. */
  readKey?: Buffer;
  writeKey?: Buffer;
  got?: number;
  sent?: number;
  askedPower?: number;
  sessionStarted?: boolean;
  /** Our half of the session id, as `_sessionStart` brought it. */
  ourSid?: number;
}
const held0 = (type: number, payload: Buffer) => Buffer.from([type, (payload.length >> 16) & 0xff, (payload.length >> 8) & 0xff, payload.length & 0xff]);
const frame = (type: number, payload: Buffer) => Buffer.concat([Buffer.from([type, (payload.length >> 16) & 0xff, (payload.length >> 8) & 0xff, payload.length & 0xff]), payload]);

export class StandInAppleTv {
  script: Script;
  port = 0;
  /** How many times a code was put "on the screen" (a first pair-setup message arrived). */
  codesShown = 0;
  connections = 0;
  /** Who is paired: the client's identifier → its public key. */
  paired = new Map<string, Buffer>();
  /** The messages that arrived, by name, in order. */
  heard: string[] = [];
  /** Every byte the stand-in was sent, for the tests that look for what must never be on the wire in the clear. */
  received: Buffer[] = [];
  /** The names the clients gave themselves in M5. */
  names: string[] = [];
  /** The requests of the sealed sessions, by name, in order; and what each last carried. */
  asked: string[] = [];
  carried: Record<string, { [key: string]: Plain }> = {};
  /** Sealed frames that did not open (a client out of step, or not holding the keys). */
  unopened = 0;
  /** The box's power state as the orders left it (1 asleep, 3 awake); before any order, the script's. */
  powerNow?: number;
  /** The texts typed into the focused field (`_tiC`), and how many times it was cleared (atv-search-1). */
  typed: string[] = [];
  cleared = 0;
  /** `_tiC` events for a session the box did not name. */
  wrongSession = 0;
  readonly fieldSession = crypto.randomBytes(16);
  /** The field's text as `_tiC` left it (read back by `_tiStart`). */
  fieldText = '';
  /**
   * Plex's own on-screen letter row (atv-search-2), as the owner's photo shows it from SPACE on: SPACE, then a to z
   * (the globe and "123" keys left of SPACE, delete right of z); the focus on "a" when the search opens; Left and
   * Right move along it, Select types the key. What it typed so far. Below it (0.9.281's photo): Down to the row of
   * filter chips, Down again to the results in two columns; Left and Right between the columns (nothing past an edge),
   * Down to the next row of results, Select opens the result in focus (or a chip's filter).
   */
  static readonly ROW = ' abcdefghijklmnopqrstuvwxyz';
  static readonly CHIPS = 7;
  rowTyped = '';
  private rowPos: number | null = null;
  private where: 'row' | 'chips' | 'results' | 'page' | 'player' = 'row';
  private page: 'description' | 'panel' | 'resume' | 'beginning' = 'description';
  /** What started the title on its page: "Play/Pause", "resume", "from the beginning". */
  started: string[] = [];
  /** What else a key did on the page: "the description panel", "the panel closed". */
  onPage: string[] = [];
  /** Plex as the keys left it: in front or the TV's home; how deep; whether its search was opened from its root. */
  front: 'tv' | 'plex' = 'tv';
  private depth: number | null = null;
  private atSearchItem = false;
  private searchOpen = false;
  /** Keys that did something where they should not: Select deep in Plex or on the TV's home, a key into the player. */
  stray: string[] = [];
  private playerState: { key: string; state: 'playing' | 'paused' } | null | undefined = undefined;
  /** The screen saver is up (`saverAtLaunch`): the next key only takes it away. Keys it took away, by name number. */
  saver = false;
  saverKeys: unknown[] = [];
  /** Plex as a new order finds it on the same box (another play in the same test), with the script changed by `more`. */
  freshPlex(more: Partial<Script> = {}): void {
    Object.assign(this.script, more);
    this.keys.length = 0;
    Object.assign(this, { front: 'tv', depth: null, atSearchItem: false, searchOpen: false, rowPos: null, where: 'row', page: 'description', playerState: undefined, chip: 0 });
    for (const list of [this.started, this.opened, this.onPage, this.stray]) list.length = 0;
    this.rowTyped = '';
  }
  /** Plex's player now (the script's until a key changed it). */
  player(): { key: string; state: 'playing' | 'paused' } | null {
    return this.playerState === undefined ? (this.script.player ?? null) : this.playerState;
  }
  private plexKey(k: unknown): void {
    if (this.depth === null) this.depth = this.script.plexDepth ?? 0;
    const p = this.player();
    if (this.front === 'plex' && p) {
      if (k === 5 && !this.script.playerStays) this.playerState = null;
      else if (k === 14) this.playerState = { ...p, state: p.state === 'paused' ? 'playing' : 'paused' };
      else if (k !== 5) this.stray.push('a key into the player');
      return;
    }
    if (this.front === 'tv') {
      if (k === 6) this.stray.push("Select on the TV's home");
      return;
    }
    if (k === 5) {
      if (this.depth > 0) this.depth--;
      else this.front = 'tv';
    } else if (k === 1 && this.depth === 0) this.atSearchItem = true;
    else if (k === 6 && this.depth === 0 && this.atSearchItem) this.searchOpen = true;
    else if (k === 6) this.stray.push('Select deep in Plex');
    else this.atSearchItem = false;
  }
  private chip = 0;
  private result = { row: 0, column: 0 };
  /** What Select opened below the letter row: "result 1 in the left column", or "a chip". */
  opened: string[] = [];
  /** The keys of `_hidC` as they came, and the bundle ids of `_launchApp`. */
  keys: { _hBtS: unknown; _hidC: unknown }[] = [];
  launched: unknown[] = [];
  /** When each `_launchApp` came (ms, the stand-in's clock). */
  launchTimes: number[] = [];
  /** The account ids of `SwitchUserAccountEvent`, as they came. */
  switched: unknown[] = [];
  /** Power questions still to be answered "asleep" after an answered switch; whether a switch replaced the session. */
  private settling = 0;
  private replaced = false;
  /** The two keys of the last connection that was verified, as the box holds them: what it sends with, what it reads with. */
  linkKeys: { out: Buffer; in: Buffer } | null = null;
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  /** The box's long-term key and its made-up identifier. */
  readonly seed = crypto.randomBytes(32);
  readonly id = Buffer.from(`AB12CD34-0000-4000-8000-STANDIN${crypto.randomBytes(3).toString('hex').toUpperCase()}`);

  constructor(script: Partial<Script> = {}) {
    this.script = { pin: '1111', ...script };
  }
  get open(): number {
    return this.sockets.size;
  }
  /** The most connections that were open at once. */
  mostOpen = 0;

  async start(): Promise<number> {
    this.server = net.createServer((s) => this.serve(s));
    await new Promise<void>((r) => this.server!.listen(0, this.script.listenOn ?? '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this.port;
  }
  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }
  /** The box drops every open connection (as when its code is dismissed on the TV). */
  hangUp(): void {
    for (const s of this.sockets) s.destroy();
  }

  private serve(socket: net.Socket): void {
    this.connections++;
    this.sockets.add(socket);
    this.mostOpen = Math.max(this.mostOpen, this.sockets.size);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    if (this.script.closeAt === 'connect') return void socket.destroy();
    let held = Buffer.alloc(0);
    const mem: Mem = {};
    const send = (type: number, payload: Buffer) => {
      const s = this.script;
      const go = () => {
        if (socket.destroyed) return;
        if (s.flood && !mem.flooded) {
          mem.flooded = true;
          for (let i = 0; i < s.flood; i++) socket.write(s.floodType ? frame(s.floodType, Buffer.from([1])) : frame(1, Buffer.alloc(0)));
        }
        if (s.chatter) socket.write(Buffer.concat([frame(1, Buffer.alloc(0)), frame(8, crypto.randomBytes(40))]));
        const out = frame(type, payload);
        if (s.trickle) for (const byte of out) socket.write(Buffer.from([byte]));
        else socket.write(out);
      };
      if (s.slowMs) setTimeout(go, s.slowMs);
      else go();
    };
    socket.on('data', (chunk) => {
      this.received.push(chunk);
      held = Buffer.concat([held, chunk]);
      while (held.length >= 4 && held.length >= 4 + held.readUIntBE(1, 3)) {
        const type = held[0];
        const payload = held.subarray(4, 4 + held.readUIntBE(1, 3));
        held = held.subarray(4 + payload.length);
        try {
          if (type === 8) this.sealed(socket, held0(type, payload), payload, mem);
          else this.message(socket, type, payload, mem, send);
        } catch {
          socket.destroy();
        }
      }
    });
  }

  private message(socket: net.Socket, type: number, payload: Buffer, mem: Mem, send: (type: number, payload: Buffer) => void): void {
    const said = readDict(payload);
    const pd = untlv(said._pd as Buffer);
    const seq = pd[6]?.[0];
    const setup = type === 3 || type === 4;
    const step = `${setup ? 'M' : 'V'}${seq}` as Step;
    this.heard.push(step);
    // The frame types: the first message in a "start" frame, the later ones in a "next" frame.
    if ((step === 'M1' && type !== 3) || (step === 'V1' && type !== 5) || ((step === 'M3' || step === 'M5') && type !== 4) || (step === 'V3' && type !== 6)) throw new Error('wrong frame type');
    if (setup && said._pwTy !== 1) throw new Error('pair-setup without _pwTy 1');
    if (step === 'V1' && said._auTy !== 4) throw new Error('pair-verify without _auTy 4');
    if (typeof said._x !== 'number') throw new Error('no _x');
    const s = this.script;
    const answerType = setup ? 4 : 6;
    if (step === 'M1') this.codesShown++;
    if (s.closeAt === step) return void socket.destroy();
    if (s.silentAt === step) return;
    if (s.garbageAt === step) return send(answerType, Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x99]));
    if (s.oversizeAt === step) return void socket.write(Buffer.concat([Buffer.from([answerType, 0xff, 0xff, 0xff]), Buffer.alloc(70_000, 7)]));
    if (s.errorAt?.step === step) return send(answerType, writeDict(tlv([[6, Buffer.from([seq + 1])], [7, Buffer.from([s.errorAt.code])], ...(s.errorAt.backOff !== undefined ? [[8, Buffer.from([s.errorAt.backOff & 0xff, s.errorAt.backOff >> 8])] as [number, Buffer]] : [])]), false));

    if (step === 'M1') {
      if (pd[0]?.[0] !== 0) throw new Error('M1 without method 0');
      mem.salt = crypto.randomBytes(16);
      const x = num(sha(mem.salt, sha(Buffer.from(`Pair-Setup:${s.pin}`))));
      mem.v = pow(G, x);
      mem.b = num(crypto.randomBytes(32));
      const k = num(sha(bytes(N), bytes(G, 384)));
      mem.B = (k * mem.v + pow(G, mem.b)) % N;
      // A real box also sends a field 27; so does this one, to see that an unknown field is passed over.
      return send(4, writeDict(tlv([[6, Buffer.from([2])], [2, mem.salt], [3, bytes(mem.B, 384)], [27, Buffer.from([1])]]), true));
    }
    if (step === 'M3') {
      const A = num(pd[3]);
      if (A % N === 0n || !mem.b || !mem.B || !mem.v || !mem.salt) throw new Error('M3 out of turn');
      const u = num(sha(bytes(A, 384), bytes(mem.B, 384)));
      const S = pow((A * pow(mem.v, u)) % N, mem.b);
      mem.K = sha(bytes(S));
      const hn = sha(bytes(N));
      const hg = sha(bytes(G));
      const m1 = sha(Buffer.from(hn.map((x, i) => x ^ hg[i])), sha(Buffer.from('Pair-Setup')), mem.salt, bytes(A), bytes(mem.B), mem.K);
      if (!m1.equals(pd[4])) return send(4, writeDict(tlv([[6, Buffer.from([4])], [7, Buffer.from([2])]]), false));
      const m2 = s.badProof ? crypto.randomBytes(64) : sha(bytes(A), m1, mem.K);
      return send(4, writeDict(tlv([[6, Buffer.from([4])], [4, m2]]), false));
    }
    if (step === 'M5') {
      if (!mem.K) throw new Error('M5 out of turn');
      const key = hkdf('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', mem.K);
      const inner = untlv(unlock(key, 'PS-Msg05', pd[5]));
      const [theirId, theirKey, theirSig] = [inner[1], inner[3], inner[10]];
      const info = Buffer.concat([hkdf('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', mem.K), theirId, theirKey]);
      if (!edCheck(theirKey, info, theirSig)) return send(4, writeDict(tlv([[6, Buffer.from([6])], [7, Buffer.from([2])]]), false));
      // The name the client gives itself: { "name": <text> } as OPACK.
      if (inner[17]) this.names.push(inner[17].toString('utf8', 7));
      this.paired.set(theirId.toString('utf8'), Buffer.from(theirKey));
      const pub = edPub(this.seed);
      const sig = crypto.sign(null, Buffer.concat([hkdf('Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info', mem.K), this.id, pub]), edKey(s.badSignature ? crypto.randomBytes(32) : this.seed));
      const sealed = lock(key, 'PS-Msg06', tlv([[1, this.id], [3, pub], [10, sig]]));
      return send(4, writeDict(tlv([[6, Buffer.from([6])], [5, sealed]]), false));
    }
    if (step === 'V1') {
      const pair = crypto.generateKeyPairSync('x25519');
      mem.mine = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
      mem.theirs = Buffer.from(pd[3]);
      mem.shared = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey: crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), mem.theirs]), format: 'der', type: 'spki' }) });
      mem.verifyKey = hkdf('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', mem.shared);
      const sig = crypto.sign(null, Buffer.concat([mem.mine, this.id, mem.theirs]), edKey(s.impostor ? crypto.randomBytes(32) : this.seed));
      const sealed = lock(mem.verifyKey, 'PV-Msg02', tlv([[1, this.id], [10, sig]]));
      return send(6, writeDict(tlv([[6, Buffer.from([2])], [3, mem.mine], [5, sealed]]), false));
    }
    if (step === 'V3') {
      if (!mem.verifyKey || !mem.mine || !mem.theirs) throw new Error('V3 out of turn');
      const inner = untlv(unlock(mem.verifyKey, 'PV-Msg03', pd[5]));
      const known = s.forgot ? undefined : this.paired.get(inner[1].toString('utf8'));
      const good = !!known && edCheck(known, Buffer.concat([mem.theirs, inner[1], mem.mine]), inner[10]);
      if (good && mem.shared) {
        this.linkKeys = { out: hkdf('', 'ServerEncrypt-main', mem.shared), in: hkdf('', 'ClientEncrypt-main', mem.shared) };
        Object.assign(mem, { readKey: this.linkKeys.in, writeKey: this.linkKeys.out, got: 0, sent: 0, askedPower: 0 });
      }
      return send(6, writeDict(tlv([[6, Buffer.from([4])], ...(good ? [] : [[7, Buffer.from([2])] as [number, Buffer]])]), false));
    }
    throw new Error('a message the stand-in does not know');
  }

  /** One sealed frame of a session: opened with the count of frames got so far, answered as the script says. */
  private sealed(socket: net.Socket, header: Buffer, payload: Buffer, mem: Mem): void {
    if (!mem.readKey || !mem.writeKey) throw new Error('a sealed frame before pair-verify');
    const count = (n: number) => {
      const b = Buffer.alloc(12);
      b.writeUInt32LE(n, 0);
      return b;
    };
    let said: { [key: string]: Plain };
    try {
      const d = crypto.createDecipheriv('chacha20-poly1305', mem.readKey, count(mem.got!++), { authTagLength: 16 });
      d.setAAD(header, { plaintextLength: payload.length - 16 });
      d.setAuthTag(payload.subarray(-16));
      said = readAny(Buffer.concat([d.update(payload.subarray(0, -16)), d.final()])) as { [key: string]: Plain };
    } catch (err) {
      this.unopened++;
      throw err;
    }
    const s = this.script;
    const name = String(said._i);
    // An event (no answer): the text field's `_tiC`, read as the box reads it (an archive naming its session).
    if (said._t === 1 && said._i === '_tiC') {
      this.asked.push('_tiC');
      const c = said._c as { _tiV?: unknown; _tiD?: unknown };
      const ops = Buffer.isBuffer(c._tiD) ? readOperation(c._tiD) : null;
      if (!ops || c._tiV !== 1 || !ops.session.equals(this.fieldSession)) this.wrongSession++;
      else if (ops.insert !== null) (this.typed.push(ops.insert), this.script.textIgnored || (this.fieldText += ops.insert));
      else if (ops.clear) (this.cleared++, this.script.clearIgnored || (this.fieldText = ''));
      return;
    }
    if (said._t !== 2 || typeof said._x !== 'number' || typeof said._c !== 'object') throw new Error('not a request');
    this.asked.push(name);
    this.carried[name] = said._c as { [key: string]: Plain };
    // The orders are written down as they arrive, whatever the box then does with them.
    if (name === '_hidC') this.keys.push({ _hBtS: (said._c as { _hBtS?: unknown })._hBtS, _hidC: (said._c as { _hidC?: unknown })._hidC });
    // Plex's letter row, while its search is open and nothing below it was reached: a tap is its key's up.
    if (name === '_hidC' && (said._c as { _hBtS?: unknown })._hBtS === 2 && this.rowPos !== null && this.where !== 'player') {
      const k = (said._c as { _hidC?: unknown })._hidC;
      const [up, down, left, right, select] = [k === 1, k === 2, k === 3, k === 4, k === 6];
      if (this.where === 'page') {
        const at = this.page;
        if (at === 'panel') {
          if (k === 5) (this.page = 'description'), this.onPage.push('the panel closed');
        } else if (at === 'resume' || at === 'beginning') {
          if (down) this.page = 'beginning';
          else if (up) this.page = 'resume';
          else if (select) (this.started.push(at === 'resume' ? 'resume' : 'from the beginning'), (this.where = 'player'));
        } else if (k === 14) {
          if (s.asksResume) this.page = 'resume';
          else (this.started.push('Play/Pause'), (this.where = 'player'));
        } else if (select) (this.page = 'panel'), this.onPage.push('the description panel');
      } else if (this.where === 'row') {
        if (left) this.rowPos = Math.max(0, this.rowPos - 1);
        else if (right) this.rowPos = Math.min(StandInAppleTv.ROW.length - 1, this.rowPos + 1);
        else if (select) this.rowTyped += StandInAppleTv.ROW[this.rowPos];
        else if (down) this.where = 'chips';
      } else if (this.where === 'chips') {
        if (left) this.chip = Math.max(0, this.chip - 1);
        else if (right) this.chip = Math.min(StandInAppleTv.CHIPS - 1, this.chip + 1);
        else if (up) this.where = 'row';
        else if (select) this.opened.push('a chip');
        else if (down) (this.where = 'results'), (this.result = { row: 0, column: s.resultsColumn ?? 0 });
      } else {
        if (left) this.result.column = 0;
        else if (right) this.result.column = 1;
        else if (down) this.result.row++;
        else if (up && this.result.row === 0) this.where = 'chips';
        else if (up) this.result.row--;
        else if (select) (this.opened.push(`result ${this.result.row + 1} in the ${this.result.column ? 'right' : 'left'} column`), (this.where = 'page'));
      }
    }
    // The screen saver takes the key (its press and its release) and nothing else happens.
    if (name === '_hidC' && this.saver) {
      if ((said._c as { _hBtS?: unknown })._hBtS === 2) {
        this.saver = false;
        this.saverKeys.push((said._c as { _hidC?: unknown })._hidC);
        this.powerNow = 3;
      }
    } else if (name === '_hidC' && (said._c as { _hBtS?: unknown })._hBtS === 2 && this.rowPos === null) this.plexKey((said._c as { _hidC?: unknown })._hidC);
    if (name === '_launchApp') this.launchTimes.push(Date.now());
    if (name === '_launchApp') this.launched.push((said._c as { _bundleID?: unknown; _urlS?: unknown })._bundleID ?? (said._c as { _urlS?: unknown })._urlS);
    if (name === 'SwitchUserAccountEvent') this.switched.push((said._c as { SwitchAccountID?: unknown }).SwitchAccountID);
    if (s.closeOn === name) return void socket.destroy();
    const write = (message: Plain) => {
      if (socket.destroyed) return;
      const plain = writeAny(message, !!s.refs);
      const head = held0(8, Buffer.alloc(plain.length + 16));
      const c = crypto.createCipheriv('chacha20-poly1305', mem.writeKey!, count(mem.sent!++ + (s.wrongNonce ? 7 : 0)), { authTagLength: 16 });
      c.setAAD(head, { plaintextLength: plain.length });
      socket.write(Buffer.concat([head, c.update(plain), c.final(), c.getAuthTag()]));
    };
    const answer = () => {
      if (s.talkative) {
        write({ _i: 'TVSystemStatus', _t: 1, _c: { state: 3 } });
        write({ _i: 'SomethingNew', _t: 1, _c: {} });
        write({ _t: 3, _x: 60_000, _c: {} });
        socket.write(frame(1, Buffer.alloc(0)));
      }
      if (s.quietTo?.includes(name)) return;
      if (s.noTo?.[name] !== undefined) return write({ _em: 'No such thing for Den Apple TV', _ec: s.noTo[name], _t: 3, _x: said._x });
      if (s.oddTo?.includes(name)) return write(name === 'FetchAttentionState' ? { _c: { state: 'three' }, _t: 3, _x: said._x } : { _c: 'not a dictionary', _t: 3, _x: said._x });
      // "Not handled", as a real box says it: no text of its own, a number, a fixed word, an empty content.
      const notHandled = () => write({ _x: said._x, _rT: 3, _ec: 58822, _ed: s.refusalWord ?? 'RPErrorDomain', _c: {}, _t: 3 });
      const question = name === 'TVRCSessionStart' || name === 'FetchAttentionState' || name === 'FetchLaunchableApplicationsEvent' || name === 'FetchUserAccountsEvent';
      if (name !== '_systemInfo' && s.refusesAll) return notHandled();
      if (question && (s.refusesQuestions || (s.needsSession && !mem.sessionStarted))) return notHandled();
      if (name === '_sessionStart') {
        if (s.refuseSession) return notHandled();
        mem.sessionStarted = true;
        mem.ourSid = said._c && typeof said._c === 'object' ? ((said._c as { _sid?: number })._sid ?? 0) : 0;
        const boxSid = s.boxSid === undefined ? 4242 : s.boxSid;
        return write({ _c: boxSid === null ? {} : { _sid: boxSid }, _t: 3, _x: said._x });
      }
      if (name === '_sessionStop') {
        // The session is found by the id it was started with: the box's half (its low 32 bits) and ours.
        const boxHalf = BigInt.asUintN(32, BigInt(s.boxSid ?? 4242));
        const ourHalf = BigInt(mem.ourSid ?? 0);
        const rule = this.replaced ? 'ours' : (s.stopRule ?? 'pyatv');
        const want = rule === 'pyatv' ? (boxHalf << 32n) | ourHalf : rule === 'swapped' ? (ourHalf << 32n) | boxHalf : rule === 'theirs' ? boxHalf : rule === 'ours' ? ourHalf : -1n;
        const got = (said._c as { _sid?: unknown })._sid;
        const same = want >= 0n && (got === `number ${want}` || (typeof got === 'number' && BigInt(got) === want));
        if (s.stopRefused || !mem.sessionStarted || !same) return write({ _rT: 3, _ed: 'RPErrorDomain', _c: {}, _x: said._x, _em: s.stopMessage ?? 'Session not found', _ec: 58809, _t: 3 });
        mem.sessionStarted = false;
        return write({ _c: {}, _t: 3, _x: said._x });
      }
      if (name === 'FetchUserAccountsEvent') return s.accounts === null ? notHandled() : write({ _c: s.accounts ?? { 'acct-0001': 'Den Profile', 'acct-0002': 'Study Profile' }, _t: 3, _x: said._x });
      if (name === 'SwitchUserAccountEvent') {
        const id = (said._c as { SwitchAccountID?: unknown }).SwitchAccountID;
        const known = Object.keys(s.accounts ?? { 'acct-0001': 1, 'acct-0002': 1 });
        if (s.refusesSwitch || typeof id !== 'string' || !known.includes(id)) return notHandled();
        this.settling = s.switchSettles ?? 0;
        if (s.switchReplacesSession) this.replaced = true;
        return write({ _c: s.switchExtra ?? {}, _t: 3, _x: said._x });
      }
      if (name === '_hidC' || name === '_launchApp') {
        const c = said._c as { _hBtS?: unknown; _hidC?: unknown; _bundleID?: unknown };
        if (s.refusesOrders) return notHandled();
        const url = (said._c as { _urlS?: unknown })._urlS;
        if (name === '_launchApp' && typeof url === 'string' && !(s.opensLinks ?? []).some((p) => url.startsWith(p)))
          return write({ _x: said._x, _rT: 3, _ec: 1, _ed: 'FBSOpenApplicationServiceErrorDomain', _eu: { BSErrorCodeDescription: 'RequestDenied' }, _c: {}, _t: 3 });
        if (name === '_launchApp' && this.launched.length <= (s.launchRefusals ?? 0)) {
          const eu = s.launchEu ?? { BSErrorCodeDescription: 'RequestDenied', NSLocalizedFailureReason: 'The request was denied by service delegate (SBMainWorkspace) for reason: Busy.' };
          return write({ _x: said._x, _rT: 3, _ec: 1, _ed: 'FBSOpenApplicationServiceErrorDomain', _eu: eu, _em: 'The request to open Den Apple TV failed', _c: {}, _t: 3 });
        }
        if (name === '_launchApp' && s.relaunchRefused && this.launched.length >= 2) return notHandled();
        // Plex opened: from the TV's home it comes back at its root (as the keys left it, when it was in front).
        if (name === '_launchApp' && typeof c._bundleID === 'string') this.front = 'plex';
        if (name === '_launchApp' && typeof c._bundleID === 'string' && (s.saverAlways || (s.saverAtLaunch !== undefined && this.launched.length === s.saverAtLaunch))) {
          this.saver = true;
          this.powerNow = 2;
          return write({ _c: {}, _t: 3, _x: said._x });
        }
        // Wake (13) and opening an app leave the box awake; sleep (12) asleep: as the owner's remote would.
        const to = name === '_launchApp' || c._hidC === 13 ? 3 : c._hidC === 12 ? 1 : undefined;
        if (to !== undefined && !s.staysAsleep) {
          if (s.changesAfterMs) setTimeout(() => (this.powerNow = to), s.changesAfterMs);
          else this.powerNow = to;
        }
        return write({ _c: {}, _t: 3, _x: said._x });
      }
      if (name === '_tiStop') return write({ _c: {}, _t: 3, _x: said._x });
      if (name === '_tiStart') {
        const taps = this.keys.filter((k) => k._hBtS === 2).length;
        const field = s.textField === 'always' || (s.textField === 'after_keys' && (s.fieldAfterTaps !== undefined ? taps >= s.fieldAfterTaps : this.searchOpen));
        if (field && this.rowPos === null && s.fieldOld) this.fieldText = s.fieldOld;
        // No field in focus: an answer with no `_tiD` (pyatv reads it as "unfocused").
        if (field && this.rowPos === null) this.rowPos = 1;
        return write({ _c: field ? { _tiV: 1, _tiD: fieldArchive(this.fieldSession, s.fieldApp === undefined ? 'com.plexapp.plex' : s.fieldApp, !!s.fieldSecure, this.fieldText) } : {}, _t: 3, _x: said._x });
      }
      let content: { [key: string]: Plain } = {};
      if (name === 'FetchAttentionState' && this.settling > 0) {
        this.settling--;
        content = { state: 1 };
      } else if (name === 'FetchAttentionState' && this.powerNow !== undefined) content = { state: this.powerNow };
      else if (name === '_systemInfo' && s.infoKeys) content = Object.fromEntries(Array.from({ length: s.infoKeys }, (_, k) => [`aKeyOfTwentyLetters${String.fromCharCode(97 + k)}`, 'some text of the box']));
      else if (name === 'FetchAttentionState') content = { state: s.wakes ? (mem.askedPower!++ ? 3 : 1) : (s.power ?? 3) };
      else if (name === 'FetchLaunchableApplicationsEvent') content = s.apps ?? { 'com.plexapp.plex': 'Plex', 'com.example.films': 'Films', 'com.example.music': 'Music' };
      else if (name !== '_systemInfo' && name !== 'TVRCSessionStart') return notHandled();
      write({ _c: content, _t: 3, _x: said._x });
    };
    if (s.sessionSlowMs) setTimeout(answer, s.sessionSlowMs);
    else answer();
  }
}
