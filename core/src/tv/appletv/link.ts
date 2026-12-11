/**
 * One connection to an Apple TV's Companion link, and the two conversations of pairing on it:
 *   - pair-setup, once, with the 4-digit code the TV shows: both sides end up holding the other's long-term key;
 *   - pair-verify, at every later connection: each side proves it still holds its key. Nothing shows on the TV.
 *
 * WHERE THE MESSAGES COME FROM (nothing here was tried on a real Apple TV before the owner's first pairing).
 * Read in the open project pyatv on Nov 16, 2026 (`protocols/companion/auth.py`, `connection.py`, `protocol.py`,
 * `auth/hap_srp.py`, `auth/hap_tlv8.py`, and its stand-in device `protocols/companion/server_auth.py`):
 *   - M1 goes in a "pair-setup start" frame, every answer and every later message in a "next" frame; the same
 *     for pair-verify. Each is an OPACK dictionary with the pairing data under `_pd`, `_pwTy: 1` on pair-setup
 *     (a code on the screen), `_auTy: 4` on the first pair-verify message, and a running number `_x`.
 *   - The fixed texts of the key derivations and the names of the nonces are pyatv's, letter for letter.
 * Two things are stricter here than in pyatv, and each is only noted when it fails, never fatal by itself,
 * because no open implementation shows what a real box does there:
 *   - the box's signature in M6 is checked (pyatv has a "TODO" there). The rule for it is HomeKit's.
 *   - the last pair-verify message (M4) is read for a "no" (pyatv does not read it).
 *
 * Every wait has a limit, the socket is closed whatever happens, and nothing read from the box is trusted:
 * frames have a size limit, unknown frames are counted and passed over up to a small number (keep-alives up to a larger one).
 *
 * NOTHING SECRET IS EVER PUT INTO AN ERROR OR A TRACE: a trace line names a message, the kinds of fields it held
 * and their lengths, never a value.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import { Frame, FrameReader, FrameTooLarge, frameEncode, type FrameIn } from './frames.ts';
import { opackDecode, opackEncode, type OpackValue } from './opack.ts';
import { Tag, TlvError, tlvDecode, tlvEncode } from './tlv8.ts';
import { hapGroup, srpClient } from './srp.ts';
import { agree, agreePublic, derive, namedNonce, seal, sign, signPublic, signedBy, unseal } from './hap.ts';

/** Why a conversation ended; `seconds` only with `wait`. Fixed words: safe to store, log and print. */
export type PairFail =
  | 'box_no_answer' // could not connect, or no answer within the limit
  | 'closed' // the box closed the connection
  | 'garbage' // what came is not the Companion link (or not as it is known here)
  | 'wrong_code'
  | 'wait' // too many wrong codes: the box asks to wait
  | 'too_many' // too many tries: the box takes no more for now
  | 'not_allowed' // the box does not take a pairing now (switched off, or not from outside its home)
  | 'busy' // the box is in another pairing
  | 'full' // the box holds as many paired devices as it takes
  | 'box_said_no' // a "no" of a kind not known here
  | 'box_did_not_know_code' // its proof was wrong: whatever answered did not know the code on the screen
  | 'refused' // pair-verify: the box no longer accepts our key
  | 'not_this_box'; // pair-verify: the answer was not signed by the box that was paired
export class PairError extends Error {
  constructor(public code: PairFail, public seconds?: number) {
    super(code);
  }
}

/** What is kept after a pairing. All of it is secret (the secrets store only). */
export interface AppleTvCredentials {
  /** Our name towards this box (a random UUID, made for it alone). */
  clientId: string;
  /** Our Ed25519 key for this box: its 32 secret bytes, hex. */
  seed: string;
  /** The box's own pairing identifier, hex of its bytes. */
  boxId: string;
  /** The box's long-term public key, hex. */
  boxKey: string;
}

/** A line of the trace: a message by name and the shape of what it held. Never a value. */
export type Trace = (line: string) => void;

/**
 * Frames nobody asked for are passed over: an event or a message of a later step, 20 at most; and empty
 * keep-alive frames (with or without a byte in them), which a box may send every few seconds while the code waits
 * to be typed: 5000 at most (more than 25 a second for the code's three minutes is no Apple TV).
 * What was passed over is counted by type, with the largest length, and said in the trace (`takeNotes`): an
 * answer that came in another kind of frame than expected must be findable in one report.
 */
/** The longest wait a box can ask for after wrong codes: an hour. (A box could otherwise switch Pair off for a day.) */
const MAX_WAIT_S = 3600;
const LIMIT_FRAMES_PASSED = 20;
const LIMIT_KEEP_ALIVES = 5000;
const two = (n: number) => n.toString(16).padStart(2, '0');
const dictOf = (v: OpackValue): { [key: string]: OpackValue } | null => (v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) ? v : null);
/** The shape of a pairing message for the trace: its tags and their lengths ("06:1 02:16 03:384"). */
const shape = (tlv: Map<number, Buffer>) => [...tlv].slice(0, 12).map(([tag, v]) => `${tag.toString(16).padStart(2, '0')}:${v.length}`).join(' ');
/** The names of a dictionary's keys, when they are of the kind the link uses ("_pd"); others are only counted. */
const keysOf = (d: { [key: string]: OpackValue }) => {
  const all = Object.keys(d);
  const known = all.filter((k) => /^_[A-Za-z]{1,6}$/.test(k)).slice(0, 8);
  return `${known.join(',') || 'none'}${all.length > known.length ? ` and ${all.length - known.length} other` : ''}`;
};

export class CompanionLink {
  private reader = new FrameReader();
  private waiting: { type: number; done: (frame: Buffer) => void; fail: (err: PairError) => void } | null = null;
  private ended: PairError | null = null;
  private passed = 0;
  private keepAlives = 0;
  private skipped = new Map<number, { n: number; largest: number }>();
  private notes: string[] = [];
  /** Given the frames first (see `read`): returns true for one it took. Set by a session after pair-verify. */
  taker: ((frame: FrameIn) => boolean) | null = null;
  private xid = crypto.randomInt(0, 0x10000);
  /** Called once when the connection is over, with why: `closed`, or `garbage` when what came was not the protocol. */
  onEnd: ((why: PairFail) => void) | null = null;

  /** Settles when the socket itself is closed (after `close`, or the box's end): the connection is gone then. */
  readonly closed: Promise<void>;
  private constructor(private socket: net.Socket) {
    socket.on('data', (chunk) => this.read(chunk));
    socket.on('error', () => this.end(new PairError('closed')));
    socket.on('close', () => this.end(new PairError('closed')));
    this.closed = new Promise((r) => socket.once('close', () => r()));
  }

  /** Connects, within the limit. The socket is destroyed when it could not. */
  static connect(host: string, port: number, limitMs: number): Promise<CompanionLink> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const fail = () => {
        clearTimeout(timer);
        socket.destroy();
        reject(new PairError('box_no_answer'));
      };
      const timer = setTimeout(fail, limitMs);
      socket.once('error', fail);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeListener('error', fail);
        socket.setNoDelay(true);
        resolve(new CompanionLink(socket));
      });
    });
  }

  get open(): boolean {
    return !this.ended;
  }

  private read(chunk: Buffer): void {
    if (this.ended) return;
    let frames;
    try {
      frames = this.reader.push(chunk);
    } catch (err) {
      if (err instanceof FrameTooLarge && this.notes.length < 4) this.notes.push(`a frame header (type ${two(err.type)}) named ${err.declared} bytes, more than is taken from a box: the connection was dropped`);
      return this.end(new PairError('garbage'));
    }
    for (const f of frames) {
      const w = this.waiting;
      // A session on this link (session.ts) takes the frames that are its own first.
      let taken = false;
      try {
        taken = !!this.taker?.(f);
      } catch {
        return this.end(new PairError('garbage'));
      }
      if (this.ended) return;
      if (taken) continue;
      if (w && f.type === w.type) {
        this.waiting = null;
        w.done(f.payload);
      } else {
        // Any other frame (a keep-alive, an event) is passed over: nothing here asked for it. Counted for the trace.
        const s = this.skipped.get(f.type) ?? { n: 0, largest: 0 };
        this.skipped.set(f.type, { n: s.n + 1, largest: Math.max(s.largest, f.payload.length) });
        if (f.type === Frame.noOp ? ++this.keepAlives > LIMIT_KEEP_ALIVES : ++this.passed > LIMIT_FRAMES_PASSED) return this.end(new PairError('garbage'));
      }
    }
  }

  private end(err: PairError): void {
    if (this.ended) return;
    this.ended = err;
    this.socket.destroy();
    const w = this.waiting;
    this.waiting = null;
    w?.fail(err);
    try {
      this.onEnd?.(err.code);
    } catch {
      /* the owner of the link looks after itself */
    }
  }

  close(): void {
    this.end(new PairError('closed'));
  }
  /** Ends the connection because what came is not the protocol (said by a session that could not open a frame). */
  drop(): void {
    this.end(new PairError('garbage'));
  }
  /** Writes one whole frame, as given. Nothing is written once the connection is over. */
  send(frame: Buffer): boolean {
    if (this.ended) return false;
    this.socket.write(frame);
    return true;
  }

  /**
   * What came from the box and was not an answer, since this was last asked: the frames passed over by type (two hex
   * digits), how many and how long, and a header that named too much. Numbers only. For the trace.
   */
  takeNotes(): string[] {
    const out = this.notes;
    this.notes = [];
    if (this.skipped.size) {
      const kinds = [...this.skipped].slice(0, 12).map(([type, s]) => `${two(type)} x${s.n} (${s.n > 1 ? 'largest ' : ''}${s.largest} byte${s.largest === 1 ? '' : 's'})`);
      out.push(`frames passed over: ${kinds.join(', ')}`);
      this.skipped.clear();
    }
    return out;
  }

  /**
   * Sends one pairing message and gives back the pairing data of the answer, which must come in a frame of type
   * `answerType` within the limit. One exchange at a time.
   */
  async exchange(step: string, type: number, answerType: number, tlv: [number, Buffer][], more: { [key: string]: OpackValue }, limitMs: number, trace: Trace): Promise<Map<number, Buffer>> {
    if (this.ended) throw this.ended;
    if (this.waiting) throw new PairError('garbage');
    const payload = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new PairError('box_no_answer'));
      }, limitMs);
      this.waiting = { type: answerType, done: (b) => (clearTimeout(timer), resolve(b)), fail: (e) => (clearTimeout(timer), reject(e)) };
      this.socket.write(frameEncode(type, opackEncode({ _pd: tlvEncode(tlv), ...more, _x: this.xid++ })));
      trace(`${step} sent`);
    })
      .catch((err: PairError) => {
        trace(`${step}: no answer (${err.code})`);
        throw err;
      })
      .finally(() => this.takeNotes().forEach(trace));
    let dict: { [key: string]: OpackValue } | null;
    try {
      dict = dictOf(opackDecode(payload));
    } catch {
      dict = null;
    }
    if (!dict) {
      trace(`answer to ${step}: ${payload.length} bytes that could not be read`);
      throw new PairError('garbage');
    }
    const pd = dict._pd;
    let said: Map<number, Buffer>;
    try {
      if (!Buffer.isBuffer(pd)) throw new Error('none');
      said = tlvDecode(pd);
    } catch {
      trace(`answer to ${step}: no pairing data (keys: ${keysOf(dict)})`);
      throw new PairError('garbage');
    }
    trace(`answer to ${step}: keys ${keysOf(dict)}; fields ${shape(said)}`);
    const error = said.get(Tag.error);
    if (error) {
      const code = error.length ? error[0] : 0;
      const back = said.get(Tag.backOff);
      // The wait is a small number, small end first; anything else is read as "a while" (a minute).
      const seconds = back && back.length >= 1 && back.length <= 4 ? Math.min(back.readUIntLE(0, back.length), MAX_WAIT_S) : 60;
      trace(`answer to ${step}: the box said no, kind ${code}${back ? `, wait ${seconds} s` : ''}`);
      // "Authentication" means the code only where the code was just proven, and our key only in a check.
      if (code === TlvError.authentication && step === 'setup M3') throw new PairError('wrong_code');
      if (code === TlvError.authentication && step.startsWith('verify')) throw new PairError('refused');
      if (code === TlvError.backOff) throw new PairError('wait', seconds);
      if (code === TlvError.maxTries) throw new PairError('too_many');
      if (code === TlvError.unavailable) throw new PairError('not_allowed');
      if (code === TlvError.busy) throw new PairError('busy');
      if (code === TlvError.maxPeers) throw new PairError('full');
      throw new PairError('box_said_no');
    }
    return said;
  }
}

const need = (tlv: Map<number, Buffer>, tag: number, step: string, trace: Trace): Buffer => {
  const v = tlv.get(tag);
  if (!v || !v.length) {
    trace(`answer to ${step}: field ${tag.toString(16).padStart(2, '0')} is missing`);
    throw new PairError('garbage');
  }
  return v;
};

/** What the box sent to begin with; held in memory while the owner reads the code off the TV. */
export interface SetupAsked {
  salt: Buffer;
  B: Buffer;
}

/** Pair-setup, first half: asks the box to show a code. After this the code is on the TV's screen. */
export async function pairSetupAsk(link: CompanionLink, limitMs: number, trace: Trace): Promise<SetupAsked> {
  const m2 = await link.exchange('setup M1', Frame.pairSetupStart, Frame.pairSetupNext, [[Tag.method, Buffer.from([0])], [Tag.state, Buffer.from([1])]], { _pwTy: 1 }, limitMs, trace);
  return { salt: need(m2, Tag.salt, 'setup M1', trace), B: need(m2, Tag.publicKey, 'setup M1', trace) };
}

/**
 * Pair-setup, second half, with the code the owner typed. Gives the credentials to keep, and whether the box's
 * own signature in its last message checked out (`signed`; see the top of the file: noted, not fatal).
 */
export async function pairSetupFinish(link: CompanionLink, asked: SetupAsked, code: string, name: string, limitMs: number, trace: Trace): Promise<{ credentials: AppleTvCredentials; signed: boolean }> {
  let proof;
  try {
    proof = srpClient(hapGroup(), 'Pair-Setup', code, asked.salt, asked.B);
  } catch {
    trace('setup M2: the box sent a value no pairing can use');
    throw new PairError('garbage');
  }
  const m4 = await link.exchange('setup M3', Frame.pairSetupNext, Frame.pairSetupNext, [[Tag.state, Buffer.from([3])], [Tag.publicKey, proof.A], [Tag.proof, proof.M1]], { _pwTy: 1 }, limitMs, trace);
  const theirs = need(m4, Tag.proof, 'setup M3', trace);
  if (theirs.length !== proof.M2.length || !crypto.timingSafeEqual(theirs, proof.M2)) {
    trace('setup M4: the proof of the box is not the one expected');
    throw new PairError('box_did_not_know_code');
  }
  trace('setup M4: the proof of the box is good');
  const seed = crypto.randomBytes(32);
  const mine = signPublic(seed);
  const clientId = crypto.randomUUID();
  const id = Buffer.from(clientId, 'utf8');
  const key = derive('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', proof.K);
  const signature = sign(seed, Buffer.concat([derive('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', proof.K), id, mine]));
  const inner = tlvEncode([[Tag.identifier, id], [Tag.publicKey, mine], [Tag.signature, signature], [Tag.name, opackEncode({ name })]]);
  const m6 = await link.exchange('setup M5', Frame.pairSetupNext, Frame.pairSetupNext, [[Tag.state, Buffer.from([5])], [Tag.encrypted, seal(key, namedNonce('PS-Msg05'), inner)]], { _pwTy: 1 }, limitMs, trace);
  let said: Map<number, Buffer>;
  try {
    said = tlvDecode(unseal(key, namedNonce('PS-Msg06'), need(m6, Tag.encrypted, 'setup M5', trace)));
  } catch (err) {
    if (err instanceof PairError) throw err;
    trace('setup M6: its sealed part could not be opened');
    throw new PairError('garbage');
  }
  trace(`setup M6: opened; fields ${shape(said)}`);
  const boxId = need(said, Tag.identifier, 'setup M5 (sealed part)', trace);
  const boxKey = need(said, Tag.publicKey, 'setup M5 (sealed part)', trace);
  if (boxKey.length !== 32 || boxId.length > 128) {
    trace('setup M6: the key or the identifier of the box has a length no pairing uses');
    throw new PairError('garbage');
  }
  const boxSignature = said.get(Tag.signature) ?? Buffer.alloc(0);
  const signed = signedBy(boxKey, Buffer.concat([derive('Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info', proof.K), boxId, boxKey]), boxSignature);
  trace(`setup M6: the signature of the box ${signed ? 'is good' : boxSignature.length ? 'did not check out by the rule known here (the check that follows decides)' : 'was not sent (the check that follows decides)'}`);
  return { credentials: { clientId, seed: seed.toString('hex'), boxId: boxId.toString('hex'), boxKey: boxKey.toString('hex') }, signed };
}

/** The two keys of a verified connection, for the later steps' sealed messages. */
export interface LinkKeys {
  out: Buffer;
  in: Buffer;
}

/**
 * Pair-verify: proves to the box that we hold our key, and to us that it is the box that was paired (its answer
 * must carry its identifier and be signed with the key kept from the pairing). Nothing shows on the TV.
 */
export async function pairVerify(link: CompanionLink, c: AppleTvCredentials, limitMs: number, trace: Trace): Promise<LinkKeys> {
  const secret = crypto.randomBytes(32);
  const mine = agreePublic(secret);
  const m2 = await link.exchange('verify M1', Frame.pairVerifyStart, Frame.pairVerifyNext, [[Tag.state, Buffer.from([1])], [Tag.publicKey, mine]], { _auTy: 4 }, limitMs, trace);
  const theirs = need(m2, Tag.publicKey, 'verify M1', trace);
  let shared: Buffer;
  let said: Map<number, Buffer>;
  let key: Buffer;
  try {
    shared = agree(secret, theirs);
    key = derive('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', shared);
    said = tlvDecode(unseal(key, namedNonce('PV-Msg02'), need(m2, Tag.encrypted, 'verify M1', trace)));
  } catch (err) {
    if (err instanceof PairError) throw err;
    trace('verify M2: its sealed part could not be opened');
    throw new PairError('garbage');
  }
  trace(`verify M2: opened; fields ${shape(said)}`);
  const boxId = need(said, Tag.identifier, 'verify M1 (sealed part)', trace);
  const signature = need(said, Tag.signature, 'verify M1 (sealed part)', trace);
  if (boxId.toString('hex') !== c.boxId) {
    trace('verify M2: the answer names another box than the one paired');
    throw new PairError('not_this_box');
  }
  if (!signedBy(Buffer.from(c.boxKey, 'hex'), Buffer.concat([theirs, boxId, mine]), signature)) {
    trace('verify M2: the answer is not signed with the key kept from the pairing');
    throw new PairError('not_this_box');
  }
  trace('verify M2: signed by the box that was paired');
  const id = Buffer.from(c.clientId, 'utf8');
  const inner = tlvEncode([[Tag.identifier, id], [Tag.signature, sign(Buffer.from(c.seed, 'hex'), Buffer.concat([mine, id, theirs]))]]);
  await link.exchange('verify M3', Frame.pairVerifyNext, Frame.pairVerifyNext, [[Tag.state, Buffer.from([3])], [Tag.encrypted, seal(key, namedNonce('PV-Msg03'), inner)]], {}, limitMs, trace);
  trace('verify M4: the box accepts our key');
  return { out: derive('', 'ClientEncrypt-main', shared), in: derive('', 'ServerEncrypt-main', shared) };
}
