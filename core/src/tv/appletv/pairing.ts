/**
 * Pairing with the Apple TVs of the home: the machine, and what is kept (docs/STATE-MACHINES.md 10.28).
 *
 * One box goes: not paired → asking (Core asked the box for a code) → code (the code is on the TV; the page asks
 * the owner for it) → verifying (the code is being proven, the keys exchanged) → paired, or failed with a reason.
 *
 * THE RULES IT KEEPS
 *  - Nothing is ever shown on a TV without the owner's own tap on "Pair": only `startPair` sends the message that
 *    makes a box show a code, and only the route of that button calls it.
 *  - NOTHING CONNECTS TO A BOX BY ITSELF: no timer, no start of Core, no look, no opening of a page. A connection
 *    may wake a sleeping box, and a waking box may switch its TV on; nobody has tried it on a real one. Core
 *    connects only after the owner's tap: on "Pair" (and for the check right after a pairing, while the owner is
 *    in front of the TV), and on "Check the connection".
 *  - One pairing at a time in the whole house (`attempt`). A second tap for the same box joins it; for another
 *    box it is refused in plain words.
 *  - The exchange in progress (the open connection, the box's values) lives in memory only. A restart of Core
 *    ends it: the connection drops, the code on the TV goes away by itself, and the page says "start again".
 *  - Requests answer at once; the talking to the box runs behind them, and every wait has a limit.
 *  - The keys are secrets: the secrets store only. The record beside them (state `appletvs`) says which box (by
 *    marks that mean something to this Mac alone), since when, and how the last check went. One record is one
 *    box: it goes to the found box that shares a mark of what the box itself says it is; the mark of the host name
 *    counts only when nothing else is known, because another box can take a name (see `matchBoxes`). No name, no address
 *    and no identifier of a box is ever stored: the name shown is the box's own, read live from the network.
 *  - A box that does not answer has told nothing: it is "not reachable now", never "unpaired". Keys the box
 *    refuses stay where they are until the owner pairs again or taps Forget.
 */
import crypto from 'node:crypto';
import { appleTvModel } from './models.ts';
import type { FoundAppleTv, Look, Marker } from './mdns.ts';

/** What of a found box tells which box it is: the marks of its own identifiers, and the mark of its host name. */
export type Marked = Pick<FoundAppleTv, 'marks' | 'hostMark'>;
import { RemoteSession, SEARCH_WAITS, actBox, askBox, isPlexId, isRemoteKey, readPower, type Acted, type Asked, type BoxNow, type Order, type Power, type RemoteKey } from './session.ts';
import { linksForKey } from '../../plex/plex.ts';
import { CompanionLink, PairError, pairSetupAsk, pairSetupFinish, pairVerify, type AppleTvCredentials, type PairFail, type SetupAsked } from './link.ts';

export type CheckResult = 'good' | 'refused' | 'not_this_box' | 'no_answer' | 'unclear';
/** The stored, non-secret record of one paired box. */
export interface AppleTvRecord {
  /** The box's first mark at the time it was paired: its name inside Core. */
  id: string;
  /** The marks of the box's own identifiers (see `Marker`), every one it was proven to have: any one finds it again. */
  marks: string[];
  /** The mark of its host name as last proven: replaced when the box is renamed, never added to. Used only when nothing else is known. */
  host?: string | null;
  /** Its model as it said it ("AppleTV14,1"): what kind of box, not which. */
  model: string | null;
  pairedAt: number;
  /** The last check that the keys still work; `goodAt`: the last one that went well. */
  check?: { at: number; result: CheckResult; goodAt?: number };
}
/** The last pairing try, in fixed words, kept for the report (it must be readable after a restart too). */
export interface LastTry {
  at: number;
  end: 'in progress' | 'paired' | 'cancelled' | TryFail;
  endedAt?: number;
  model: string | null;
  steps: string[];
}
export type TryFail = PairFail | 'took_too_long' | 'not_found' | 'store_failed';

/**
 * Which found box is which paired record, and the name of each row towards the page. One record goes to at most
 * one box, one box to at most one record:
 *   1. a box that shares a mark of its own identifiers with a record is that record's box;
 *   2. only then, a record still without a box takes a box of its host name, and only when one of the two says no
 *      identifier at all (two that both say identifiers and share none are two boxes, whatever they are called).
 * Whether a box really is the paired one is proven later, by pair-verify. A box with no record gets a row of its
 * own: by its first mark, or a name made from it when a record already goes by that mark.
 */
export function matchBoxes<B extends Marked>(boxes: B[], records: AppleTvRecord[]): { rows: { id: string; box: B; rec: AppleTvRecord | null }[]; boxOf: Map<string, B> } {
  const boxOf = new Map<string, B>();
  const recOf = new Map<B, AppleTvRecord>();
  const newest = [...records].sort((a, b) => b.pairedAt - a.pairedAt);
  const give = (rec: AppleTvRecord, box: B | undefined) => {
    if (!box) return;
    boxOf.set(rec.id, box);
    recOf.set(box, rec);
  };
  for (const rec of newest) give(rec, boxes.find((b) => !recOf.has(b) && b.marks.some((m) => rec.marks.includes(m))));
  for (const rec of newest) if (!boxOf.has(rec.id) && rec.host) give(rec, boxes.find((b) => !recOf.has(b) && b.hostMark === rec.host && !(rec.marks.length && b.marks.length)));
  const rows: { id: string; box: B; rec: AppleTvRecord | null }[] = [];
  const used = new Set(records.map((r) => r.id));
  for (const box of boxes) {
    const rec = recOf.get(box) ?? null;
    let id = rec?.id ?? box.marks[0] ?? box.hostMark;
    if (!id) continue;
    if (!rec && used.has(id)) id = crypto.createHash('sha256').update(`row:${id}`).digest('hex').slice(0, 12);
    if (!rec && used.has(id)) continue;
    used.add(id);
    rows.push({ id, box, rec });
  }
  return { rows, boxOf };
}

type TryState = 'asking' | 'code' | 'verifying';
/** Why an asking ended before any question could be asked. */
export type AskFail = 'not_found' | 'box_no_answer' | 'refused' | 'garbage' | 'took_too_long' | 'nothing_answered' | 'questions_refused';
/**
 * The trace of the last asking of one box (state `appletv.asks`, by box): when, how it ended, what kind of box it
 * was (its model and tvOS as it said them: what kind, not which), and the lines. One per box, so that the report of
 * a home with three boxes shows three askings and not only the last.
 */
interface AskTrace {
  at: number;
  end: string;
  says?: string;
  steps: string[];
}
/**
 * What is kept of a box's answers (state `appletv.asked`): words, a count, and Plex's own bundle id. Nothing of any
 * other app. `at` is the last asking in which the box answered anything, and what it said of being awake then.
 * What it says of its apps is kept until it says otherwise: an asking in which it did not say keeps the earlier
 * word, with the time it was really said (`appsAt`). Silence writes over nothing.
 */
export interface AskedRecord {
  at: number;
  power: Power;
  powerAtEnd: Power;
  apps: number | null;
  plex: 'yes' | 'no' | 'unknown';
  plexId?: string;
  /** When the box last said which apps are on it (so: when `apps`, `plex` and `plexId` were said). */
  appsAt?: number;
}
/** The owner's orders (slice 2). */
export type OrderKind = Order['what'];
/** How an order ended: sent (the box answered it), or why not, in codes the card turns into words. */
export type OrderEnd = 'done' | 'order_refused' | 'order_unanswered' | 'plex_not_listed' | 'plex_unconfirmed' | 'plex_after_switch' | 'playing' | 'sent_not_seen' | 'plex_open_choose' | 'other_item' | 'other_item_stopped' | 'search_not_open' | 'not_typed' | 'search_none' | 'show_open' | 'no_title' | 'box_playing' | 'box_paused_same' | 'not_stopped' | 'plex_not_reopened' | AskFail | 'cut';
/**
 * The last order given to one box (state `appletv.acts`, by box): which, when, how it ended (`code` for the card,
 * `end` in the report's words), what the box said of its power after it, what kind of box, and the trace.
 */
interface ActTrace {
  /** Open Plex only: what became of the switch to the profile chosen for Plex (slice 3). */
  profile?: Acted['profile'];
  /** Open Plex only: the box was woken first (slice 3, pass 2). */
  wokeFirst?: boolean;
  at: number;
  endedAt: number;
  what: OrderKind;
  code: OrderEnd;
  end: string;
  after?: Power;
  says?: string;
  /** Play by Search: how far it went, in fixed words. */
  reached?: string[];
  steps: string[];
}
/** The remote's last use of one box (state `appletv.remote`, by box): for the report; nothing is ever sent from it. */
interface RemoteRecord {
  openedAt: number;
  closedAt: number | null;
  end: string | null;
  /** The keys by name and how often each was tapped; the answers counted. */
  keys: Partial<Record<RemoteKey, number>>;
  answers: { answered: number; refused: number; no_answer: number };
  steps: string[];
}
/** The Plex player the mini player's remote is opened for: its id, and its product and address as Plex says them now. */
export interface RemotePlayer {
  id: string;
  product: string;
  address: string;
  /**
   * Item 13: not a Plex player but a film CineHarbor sent straight to this box by AirPlay (the mini player's `air:` play):
   * the box it was sent to. Known for certain (the play itself went to it), so no address is matched; it holds only
   * while that play goes on (`airplayOn`).
   */
  airplay?: string;
}
/** A player that may be an Apple TV at all: Plex for Apple TV, with an address; or a film sent straight to a box. */
const playerFits = (p: RemotePlayer | null | undefined): p is RemotePlayer => !!p && (!!p.airplay || (!!p.address && /apple ?tv|tvos/i.test(p.product)));
/** The power of one box (state `appletv.power`): what, since when, and from what Core learnt it (P1). */
interface PowerRecord {
  state: Power;
  at: number;
  source: 'asking' | 'order' | 'plex' | 'read';
}
/** A power read under way: its connection, and why a tap ended it. */
interface PowerRead {
  id: string;
  link: CompanionLink | null;
  off: string | null;
}
interface RemoteConn {
  turn: number;
  /** Bound to this player (opened from the mini player): connected only when it is proved to be this box. */
  player?: RemotePlayer;
  /** Why the connection was not made, when the page should say so. */
  failure?: 'unsure_box';
  record: RemoteRecord;
  link: CompanionLink | null;
  ready: Promise<RemoteSession | null>;
  chain: Promise<unknown>;
  idle: NodeJS.Timeout | null;
  closing: boolean;
}
/** The asking or order in progress, saved before the box is reached (state `appletv.job`, by box). */
interface AskJob {
  what: 'ask' | OrderKind;
  since: number;
  until: number;
  /** Play only: the item to open (saved with the job; a job a restart cut is closed, never sent again). */
  item?: PlayItem;
}
/** The same in memory, with the connection it holds (closed by Forget and when Core stops) and whether it was called off. */
interface RunningAsk extends AskJob {
  link: CompanionLink | null;
  off: boolean;
  /** Core is stopping: the asking ends "cut by a restart", which is what happened to it. */
  stopping?: boolean;
}

interface Try {
  box: string;
  /** A random word the page keeps, so it can tell its own try from a later one (or from none, after a restart). */
  token: string;
  state: TryState;
  since: number;
  until: number;
  startedAt: number;
  model: string | null;
  /** What tells the box that showed the code, as it said it when Core connected: the pairing is filed under these. */
  marks: string[];
  host: string | null;
  link: CompanionLink | null;
  asked: SetupAsked | null;
  timer: NodeJS.Timeout | null;
  steps: string[];
}
interface End {
  token: string;
  end: 'paired' | 'failed' | 'cancelled';
  error?: TryFail;
  /** With `wait`: when the box takes a new try. */
  retryAt?: number;
  at: number;
}

export interface AppleTvView {
  id: string;
  /** The box's own name as it says it now; null when it does not answer now. */
  name: string | null;
  model: string | null;
  kind: { name: string; year: number } | null;
  found: boolean;
  /** Whether the box says it takes a pairing with a code. */
  canPair: 'yes' | 'off' | 'not_offered' | 'not_said';
  paired: boolean;
  pairedAt: number | null;
  check: { at: number; result: 'good' | 'refused' | 'no_answer' | 'unclear' } | null;
  /** A check of the keys is running now (the owner asked for it, or a pairing just ended). */
  checking: boolean;
  /** The owner's "Ask the Apple TV" is running now. */
  asking: boolean;
  /** One of the owner's orders is running now: which. */
  acting: OrderKind | null;
  /** The last order given to the box, how it ended, and what it said of its power after it. Null: none yet. */
  act: { at: number; what: OrderKind; code: OrderEnd; after: Power | null; profile?: Acted['profile']; wokeFirst?: boolean } | null;
  /** The last power state the box said (in an asking or after an order), and when it said it. Null: never said. */
  /** The box's power as Core last learnt it, since when and from what (P1); null: never learnt. */
  power: { at: number; state: Power; source: PowerRecord['source'] } | null;
  /** Whether "Open Plex" can be given: the box listed Plex at its last asking, under an id kept here. */
  plexKept: boolean;
  /**
   * The box's profiles as its last asking that said them listed them (slice 3): a handle and the name, for the owner's
   * own screen only. Null: not known yet (ask the Apple TV first).
   */
  accounts: { key: string; name: string }[] | null;
  /** The handle of the profile chosen for Plex; null: none (Plex is opened without switching). */
  profile: string | null;
  /** When a chosen profile was let go because the box no longer listed it; null once the owner chooses again. */
  profileLost: number | null;
  /**
   * What the box last said when asked (the owner's tap), and when: was it awake (`woke`: it was asleep and the
   * asking woke it), is Plex on it (`plexAt`: when it said so, if that was at an earlier asking). Null: never said.
   */
  asked: { at: number; power: Power; woke: boolean; plex: 'yes' | 'no' | 'unknown'; plexAt: number | null } | null;
  /** How the last asking failed before it could ask anything, for ten minutes: fixed words. */
  askFailed?: AskFail;
  pairing: { try: string; state: TryState; since: number; until: number } | null;
  last: { try: string; end: 'paired' | 'failed' | 'cancelled'; error?: TryFail; seconds?: number; at: number } | null;
}
export interface AppleTvList {
  looking: boolean;
  lookedAt: number | null;
  /** How the last look went: `none` when no device answered at all (which says nothing about the boxes). */
  look: 'never' | 'ok' | 'none' | 'failed' | 'not_a_mac';
  boxes: AppleTvView[];
  /** The one pairing in progress in the house, if any. */
  pairing: { box: string; state: TryState; since: number; until: number } | null;
  now: number;
}

interface Deps {
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  secrets: { get: () => { appleTvPairings?: string; appleTvSalt?: string }; set: (patch: { appleTvPairings?: string; appleTvSalt?: string }) => void };
  look: { look: () => Promise<Look>; mark: Marker | null };
  log?: (line: string) => void;
  /** Plex's sessions now (A3: was the title seen playing on the box?); null: Plex did not answer or is not connected. */
  sessions?: () => Promise<PlexSession[] | null>;
  /** The title as Plex knows it (Play by Search); null: Plex did not answer, or has no such item. */
  title?: (ratingKey: string) => Promise<PlayTitle | null>;
  /** The path to the screen walked before Wake, Open Plex and Play (tv/screenpath.ts); never stops the order. */
  path?: (box: string) => Promise<unknown>;
  /** Whether the box has a path to the screen set (its order's time then has the walk's added). */
  hasPath?: (box: string) => boolean;
  /**
   * Before a play in Plex (item 1): another way's play on the box (straight on it by AirPlay) ended first; what was done,
   * in fixed words for the trace, or null when nothing played there that way.
   */
  endOther?: (box: string) => Promise<string | null>;
  /**
   * Before a play in Plex: the title's subtitle choice, when it points at a file that is gone, mended (docs 8.20,
   * 30 s at most; never stops the order). What happened, in fixed words for the trace, or null when nothing was to do.
   */
  beforePlay?: (ratingKey: string) => Promise<string | null>;
  /** The box plays a film sent straight to it by AirPlay now (item 13: its remote from the mini player is for it). */
  airplayOn?: (box: string) => boolean;
}
/** One session of Plex as the watch after Play reads it: the item, and the player's product and address. */
export interface PlexSession {
  ratingKey: string;
  product?: string;
  address?: string;
  /** playing, paused or buffering, as Plex says it. */
  state?: string;
}
/** What Play opens (A2): the item's key in Plex, the server's id, and its kind (the trace says the kind only). */
export interface PlayItem {
  ratingKey: string;
  server: string;
  kind: 'movie' | 'episode';
  /** How the item was checked against this Plex server (`resolvePlayItem`): said in the trace as yes/no and lengths. */
  checks?: { keyHere: boolean; keyLength: number; serverHere: boolean; serverLength: number };
  /** The sheet's "From the start" (Play by Search: Plex's Resume or Play from the beginning). */
  fromStart?: boolean;
  /**
   * The owner's tap after the box was found busy (atv-busy): stop what is on it and play this, or continue this.
   * `replace` (item 1, the watch sheet): a new title chosen ends what plays there by itself: another title is
   * stopped, this title paused is continued.
   */
  takeOver?: 'stop' | 'continue' | 'replace';
}
/**
 * How Play reaches the title in Plex on the box (atv-search-1): by Plex's own Search, driven with the remote and the
 * text field, since Plex's links did not open the right item (the owner's tries on 0.9.271 to 0.9.277: Plex stopped on
 * Home). The link way stays, unused; removing it needs the owner's word.
 */
export const PLAY_BY: 'search' | 'link' = 'search';
/** The title as Plex knows it, for its Search: a film's own; an episode's and its show's; whether Plex keeps a position. */
export interface PlayTitle {
  title: string;
  show: string | null;
  resume: boolean;
}
/**
 * The link forms Play tries (L2), one per tap, by letter. Plex documents none of them; every key is percent-encoded.
 * (a) the play link reported by Plex's users to start a film on an Apple TV from an automation; (b) the server's own
 * path to the item, with autoPlay; (c) the link CineHarbor's Watch in Plex button opens on a phone (`linksForKey`:
 * the app needs `metadataType`); (d) the web app's link to the title's page. A trace names the letter only.
 */
export const LINK_FORMS = ['a', 'b', 'c', 'd'] as const;
export function linkForm(item: PlayItem, form: string): { form: string; url: string } {
  const links = linksForKey(item.server, item.ratingKey, item.kind);
  const url =
    form === 'a'
      ? links.app.replace('plex://preplay/', 'plex://play/')
      : form === 'b'
        ? `plex://server://${item.server}/com.plexapp.plugins.library/library/metadata/${item.ratingKey}?autoPlay=1`
        : form === 'c'
          ? links.app
          : links.web;
  return { form, url };
}

/** A name from the network, made safe to show: no control or direction characters, cut. */
const shownName = (text: string) =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[​-‏‪-‮⁠⁦-⁩﻿]/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const KEPT_STEPS = 60;

export class AppleTvPairing {
  /** Every wait's limit. Tests shorten them. */
  private limits = {
    /** Connecting to the box, per address tried (two at most). */
    connectMs: 5_000,
    /** One message and its answer. */
    stepMs: 10_000,
    /** From the tap to the code being on the TV: a look, the connecting, the first message. */
    askMs: 30_000,
    /** How long the code may wait to be typed. */
    codeMs: 180_000,
    /** From the code being sent to the end. */
    verifyMs: 40_000,
    /** A look younger than this is not made again before connecting. */
    lookFreshMs: 60_000,
    /** A refusal is asked about once more after this long before it is believed. */
    recheckMs: 60_000,
    /** "Ask the Apple TV": one question and its answer, and the whole asking from the tap to the closed connection. */
    askStepMs: 5_000,
    askWholeMs: 30_000,
    /** Open Plex in all: after a switch the box is given up to 8 s to settle, and a refused launch one more try. */
    plexWholeMs: 40_000,
    /** After a switch, a launch the app service refused is tried once more this long after. */
    launchGapMs: 2_000,
    /** After an order, the box is asked about its power every this long, five times at most. */
    pollMs: 1_000,
    /** After Play's link: Plex's sessions are read every this long, for this long at most (A3). */
    watchEveryMs: 2_000,
    /** Play (L1): Plex's settle between its plain launch and the link: a cold start, and Plex opened by us lately. */
    playSettleColdMs: 6_000,
    playSettleWarmMs: 2_000,
    watchMs: 20_000,
    /** Play by Search: from Plex open to Play pressed (keys, the field, the results, the title's page). */
    searchMs: 90_000,
    /** The walk of the path to the screen before an order, at most (TV 35 s, input 8 s, switcher 3 s). */
    pathMs: 50_000,
    /** Another way's play on the box (AirPlay) ended before a play in Plex (item 1). */
    otherMs: 15_000,
    /** The remote's connection is closed after this long without a key (P7-7). */
    remoteIdleMs: 60_000,
    /** The remote's connection must be ready (look, connect, keys, session) within this long. */
    remoteOpenMs: 15_000,
    /** A Plex player is matched to a box only by the addresses of a look younger than this (P7-8, W-1). */
    remoteMatchMs: 60_000,
    /** While something plays on an Apple TV, the look is renewed when it is this old, before the match lapses. */
    remoteRenewMs: 40_000,
    /** The page's power read of one box, from the look to the closed connection. */
    readWholeMs: 15_000,
    /** How long the end of a try is shown to the pages. */
    endShownMs: 10 * 60_000,
  };
  private now: () => number = () => Date.now();
  /** The Mac's side: tests put their own here. */
  private connect: (host: string, port: number, limitMs: number) => Promise<CompanionLink> = (h, p, l) => CompanionLink.connect(h, p, l);
  private pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms).unref());

  private seen: { at: number; boxes: FoundAppleTv[] } | null = null;
  private lookNote: AppleTvList['look'] = 'never';
  private lookedAt: number | null = null;
  private looking: Promise<void> | null = null;
  private attempt: Try | null = null;
  private ends = new Map<string, End>();
  private checking = new Map<string, { turn: number; run: Promise<CheckResult | 'not_paired'> }>();
  /** How many times each box was paired or forgotten in this run of Core: tells one pairing from the next, also within one tick of the clock. */
  private turns = new Map<string, number>();
  /** The askings in progress, by box (one per box), and how the last one of a box failed before it could ask. */
  private asks = new Map<string, RunningAsk>();
  private askEnds = new Map<string, { at: number; error: AskFail }>();
  /** The remote's connections, by box: one at most per box, in memory only. */
  private remotes = new Map<string, RemoteConn>();
  /** The end of each remote being closed, by box: what connects to that box next waits for it (one connection per box). */
  private remoteEnds = new Map<string, Promise<void>>();
  /** When an order last opened Plex on each box (memory: after a restart Plex counts as cold, the longer settle). */
  private plexOpenedAt = new Map<string, number>();
  /** The page's power read: the run under way (one at a time), the box being read, and when each box was last read. */
  private readRun: Promise<void> | null = null;
  private reading: PowerRead | null = null;
  private readAt = new Map<string, number>();
  /** The last look's answer whole: the list of devices at home reads every device out of it (devices-1). */
  private lastLook: Look | null = null;
  /** When the mini player's match last started a look of its own (one a minute at most). */
  private matchLookAt = 0;

  constructor(private d: Deps) {
    d.look.mark = (kind, value) => this.mark(kind, value);
    this.closeCutJobs();
    this.closeCutRemotes();
  }

  /**
   * A saved asking found at the start is one that a restart of Core cut off: its connection went with Core. It is
   * closed as that and never repeated (the owner taps again).
   */
  /** What kind of box a trace is of, for the report: its model and tvOS as it said them, each only in its proper shape. */
  private saysOf(model: string | null, os: string | null): { says?: string } {
    const m = model && /^AppleTV\d{1,3},\d{1,2}$/.test(model) ? model : null;
    const o = os && /^\d{1,2}(\.\d{1,2}){0,2}$/.test(os) ? os : null;
    return m || o ? { says: [m, o ? `tvOS ${o}` : null].filter(Boolean).join(' · ') } : {};
  }
  /** Removes everything kept of one box beside its record and keys (see `BOX_STORES`). Throws when a store does. */
  private dropBox(id: string): void {
    for (const key of BOX_STORES) {
      const all = { ...(this.d.state.get<Record<string, unknown>>(key) ?? {}) };
      if (id in all) (delete all[id], this.d.state.set(key, all));
    }
  }
  /** The last order of each kind of one box, for the report (slice 3): one report shows wake, sleep and Open Plex. */
  private keepByKind(id: string, record: ActTrace): void {
    const all = { ...(this.d.state.get<Record<string, Partial<Record<OrderKind, ActTrace>>>>('appletv.ordersByKind') ?? {}) };
    all[id] = { ...(all[id] ?? {}), [record.what]: record };
    this.d.state.set('appletv.ordersByKind', all);
  }
  private closeCutJobs(): void {
    try {
      const jobs = this.d.state.get<Record<string, AskJob>>('appletv.job');
      const cut = jobs && typeof jobs === 'object' ? Object.values(jobs).filter((j) => j && typeof j.since === 'number') : [];
      if (!cut.length) return;
      const traces = { ...(this.d.state.get<Record<string, AskTrace>>('appletv.asks') ?? {}) };
      const records = this.records();
      const acts = { ...(this.d.state.get<Record<string, ActTrace>>('appletv.acts') ?? {}) };
      for (const [id, j] of Object.entries(jobs ?? {})) {
        if (!j || typeof j.since !== 'number' || !records.some((r) => r.id === id)) continue;
        const says = this.saysOf(records.find((r) => r.id === id)?.model ?? null, null);
        // An order cut by a restart is never sent again: it is written down as cut, and the owner taps again.
        if (j.what === 'wake' || j.what === 'sleep' || j.what === 'plex' || j.what === 'play') {
          acts[id] = { at: j.since, endedAt: j.since, what: j.what, code: 'cut', end: 'cut by a restart', ...says, steps: [] };
          this.keepByKind(id, acts[id]);
          this.d.state.set('appletv.lastAct', { at: j.since, what: j.what, end: 'cut by a restart' });
        } else traces[id] = { at: j.since, end: 'cut by a restart', ...says, steps: [] };
      }
      this.d.state.set('appletv.acts', acts);
      this.d.state.set('appletv.asks', traces);
      // The last asking is said cut only when an asking was cut (an order cut is written as the last order, above).
      const askings = cut.filter((j) => j.what === 'ask' || j.what === undefined);
      if (askings.length) this.d.state.set('appletv.lastAsk', { at: Math.max(...askings.map((j) => j.since)), end: 'cut by a restart' });
      this.d.state.set('appletv.job', {});
    } catch {
      /* said by State now as long as it stands */
    }
  }

  private log(line: string): void {
    try {
      this.d.log?.(`Apple TV pairing: ${line}`);
    } catch {
      /* a log that fails stops nothing */
    }
  }

  // --- what is kept ------------------------------------------------------------------------------------------
  /** A mark: names a box to this Mac alone. The value it is made from is not kept anywhere. */
  private mark(kind: string, value: string): string {
    let salt = this.d.secrets.get().appleTvSalt;
    if (!salt) this.d.secrets.set({ appleTvSalt: (salt = crypto.randomBytes(32).toString('hex')) });
    return crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update(`${kind}:${value}`).digest('hex').slice(0, 12);
  }
  /**
   * The handle the page has for one of a box's accounts: keyed with this install's secret and the box, so it says
   * nothing about the account to anyone without the secret, and one account has another handle on another box.
   */
  private accountKey(box: string, account: string): string {
    return this.mark('account', `${box}:${account}`);
  }
  records(): AppleTvRecord[] {
    const list = this.d.state.get<AppleTvRecord[]>('appletvs');
    return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && Array.isArray(r.marks) && typeof r.pairedAt === 'number') : [];
  }
  private keys(): Record<string, AppleTvCredentials> {
    try {
      const all = JSON.parse(this.d.secrets.get().appleTvPairings ?? '{}') as Record<string, AppleTvCredentials>;
      return all && typeof all === 'object' ? all : {};
    } catch {
      return {};
    }
  }
  /** Which boxes have keys in the secrets store (their names inside Core, never a key): for State now. */
  keyIds(): string[] {
    return Object.keys(this.keys());
  }
  private matched() {
    return matchBoxes(this.seen?.boxes ?? [], this.records());
  }
  /** The found box of a row: of a paired record, or of an unpaired box's own row. */
  private boxOf(id: string): FoundAppleTv | null {
    return this.matched().rows.find((r) => r.id === id)?.box ?? null;
  }
  private saveTry(a: Try, end: LastTry['end']): void {
    try {
      const t: LastTry = { at: a.startedAt, end, ...(end === 'in progress' ? {} : { endedAt: this.now() }), model: a.model, steps: a.steps.slice(-KEPT_STEPS) };
      this.d.state.set('appletv.lastTry', t);
    } catch {
      /* the try itself goes on */
    }
  }

  // --- looking -----------------------------------------------------------------------------------------------
  /** Starts a look for the Apple TVs (a Bonjour question: nothing shows on any screen). One at a time. */
  look(): Promise<void> {
    this.looking ??= this.d.look
      .look()
      .then((look) => {
        this.lookedAt = this.now();
        this.lastLook = look;
        if (!look.asked) this.lookNote = 'not_a_mac';
        else if (look.late || look.failed || (look.ports === 0 && !look.boxes.length)) this.lookNote = 'failed';
        else if (!look.answers && !look.boxes.length) this.lookNote = 'none';
        else this.lookNote = 'ok';
        // A look that learnt nothing forgets nobody: what was seen before stays until a look sees the network again.
        if (look.asked && this.lookNote === 'ok') this.seen = { at: this.lookedAt, boxes: look.boxes.filter((b) => !b.maybe) };
      })
      .catch(() => {
        this.lookedAt = this.now();
        this.lookNote = 'failed';
      })
      .finally(() => (this.looking = null));
    return this.looking;
  }
  private async freshLook(): Promise<void> {
    if (!this.seen || this.now() - this.seen.at > this.limits.lookFreshMs) await this.look();
  }

  // --- the remote (P7-6 to P7-9) -------------------------------------------------------------------------------
  /** An asking, an order, a check or a pairing has the box to itself: a key meanwhile is refused. */
  // --- the power of each box (P1 to P5) -------------------------------------------------------------------------
  /**
   * The box's power as Core last learnt it, with since when and from what (`appletv.power`): an asking, an order's
   * last answer, a Plex session from the box's player, or the page's read. Kept only for a paired box.
   */
  private setPower(id: string, state: Power, source: PowerRecord['source']): void {
    try {
      if (!this.records().some((r) => r.id === id)) return;
      this.d.state.set('appletv.power', { ...(this.d.state.get<Record<string, PowerRecord>>('appletv.power') ?? {}), [id]: { state, at: this.now(), source } });
    } catch {
      /* the next answer says it again */
    }
  }
  private powerNow(id: string): PowerRecord | null {
    const p = (this.d.state.get<Record<string, PowerRecord>>('appletv.power') ?? {})[id];
    return p && typeof p.at === 'number' && (p.state === 'awake' || p.state === 'asleep' || p.state === 'unknown') ? p : null;
  }
  /**
   * A Plex session plays from this box's player (matched for certain, `boxForPlayer`): the box is awake. Written at
   * most once a minute while it stays so (the mini player asks every few seconds).
   */
  notePlaying(id: string): void {
    const p = this.powerNow(id);
    if (p && p.state === 'awake' && this.now() - p.at < 60_000) return;
    this.setPower(id, 'awake', 'plex');
  }
  /**
   * The page's power read (P3): when the card or a title page with Apple TV buttons is shown. Each paired box at
   * most once a minute (and not when its power is known from the last minute), one box at a time, never one that
   * an asking, an order, a check, a pairing or the remote holds; the only connection without a tap, and it asks
   * the power question only. Two pages at once share one run. Ends when every box was read or passed over.
   */
  readPowers(): Promise<void> {
    this.readRun ??= this.readAll()
      .catch(() => {})
      .finally(() => (this.readRun = null));
    return this.readRun;
  }
  private async readAll(): Promise<void> {
    for (const rec of this.records()) {
      const id = rec.id;
      const now = this.now();
      const known = this.powerNow(id);
      if (!this.paired(id) || this.remoteBusy(id) || this.remotes.has(id) || this.remoteEnds.has(id)) continue;
      // Known from the last minute by the box itself (not by a Plex session, which may outlive the box's sleep): no read.
      if ((known && known.state !== 'unknown' && known.source !== 'plex' && now - known.at < 60_000) || now - (this.readAt.get(id) ?? -Infinity) < 60_000) continue;
      this.readAt.set(id, now);
      await this.readOne(id);
    }
  }
  private async readOne(id: string): Promise<void> {
    const steps: string[] = ['power read for the page: only the power question is asked; nothing is changed on the box'];
    const trace = (line: string) => void (steps.length < KEPT_STEPS && steps.push(line));
    const turn = this.turns.get(id) ?? 0;
    const run: PowerRead = { id, link: null, off: null };
    this.reading = run;
    const until = this.now() + this.limits.readWholeMs;
    let end = 'nothing answered';
    // The whole read has one limit of its own (rule 7).
    const timer = setTimeout(() => {
      trace('the time of the read was over: the connection was closed');
      run.link?.close();
    }, this.limits.readWholeMs);
    timer.unref?.();
    let finished: () => void = () => {};
    const ended = new Promise<void>((r) => (finished = r));
    this.remoteEnds.set(id, ended);
    try {
      await this.freshLook();
      const box = this.boxOf(id);
      const credentials = this.keys()[id];
      if (run.off) end = run.off;
      else if (!box || !box.port || !box.addresses.length || !credentials) end = box ? 'the box did not say where it is' : 'the box did not answer the look';
      else if (!(run.link = await this.open(box))) end = 'could not connect';
      else if (run.off) end = run.off;
      else {
        trace('connected');
        const keys = await pairVerify(run.link, credentials, Math.min(this.limits.stepMs, Math.max(1, until - this.now())), trace);
        const power = await readPower(run.link, keys, whoOf(credentials), { stepMs: this.limits.askStepMs, until }, trace, () => this.now());
        end = run.off ?? power;
        // An answer of a read that a tap ended, or of a pairing that changed meanwhile, is not kept (rule 3).
        if (!run.off && (this.turns.get(id) ?? 0) === turn && power !== 'unknown') this.setPower(id, power, 'read');
      }
    } catch {
      end = run.off ?? 'the keys were not taken';
    } finally {
      clearTimeout(timer);
      if (run.link) {
        run.link.takeNotes().forEach(trace);
        run.link.close();
        trace('closed');
        await Promise.race([run.link.closed, new Promise<void>((r) => setTimeout(r, 2000).unref?.())]);
        // A moment for the box to see the end too, before the next connection to it comes (as the remote's close).
        await new Promise<void>((r) => setTimeout(r, 100).unref?.());
      }
      if (this.reading === run) this.reading = null;
      finished();
      if (this.remoteEnds.get(id) === ended) this.remoteEnds.delete(id);
    }
    try {
      if (this.records().some((r) => r.id === id) && (this.turns.get(id) ?? 0) === turn)
        this.d.state.set('appletv.powerReads', { ...(this.d.state.get<Record<string, unknown>>('appletv.powerReads') ?? {}), [id]: { at: this.now(), end, steps } });
    } catch {
      /* the next read says it */
    }
  }
  /** An owner's tap on a box ends a power read of it under way: the tap has the box alone. */
  private endRead(id: string, why: string): void {
    const r = this.reading;
    if (!r || r.id !== id || r.off) return;
    r.off = why;
    r.link?.close();
  }

  /** A film sent straight to this very box by AirPlay goes on now (item 13): the remote is for that box for certain. */
  private airplayHere(id: string, player: RemotePlayer): boolean {
    return player.airplay === id && !!this.d.airplayOn?.(id);
  }
  private remoteBusy(id: string): boolean {
    return this.asks.has(id) || this.checking.has(id) || this.attempt?.box === id;
  }
  private paired(id: string): boolean {
    return this.records().some((r) => r.id === id) && !!this.keys()[id];
  }
  /** The page opened the remote: its connection is made now, so that the first tap is quick. Answers at once. */
  remoteOpen(id: string): { ok: true } | { ok: false; error: 'not_paired' | 'busy' } {
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (this.remoteBusy(id)) return { ok: false, error: 'busy' };
    this.remoteConn(id);
    return { ok: true };
  }
  /**
   * One tap of one key, on the box's one connection (made now if there is none). Taps that come together are sent
   * one after the other, in the order they came; each is sent once, never again by itself.
   */
  async remoteKey(id: string, key: unknown, player?: RemotePlayer | null): Promise<{ ok: true } | { ok: false; error: 'not_paired' | 'busy' | 'bad_key' | 'no_connection' | 'refused' | 'no_answer' | 'unsure_box' }> {
    if (!isRemoteKey(key)) return { ok: false, error: 'bad_key' };
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (this.remoteBusy(id)) return { ok: false, error: 'busy' };
    // From the mini player (`player` given): only for a player that may be this box, and on a connection bound to it.
    if (player !== undefined && !playerFits(player)) return { ok: false, error: 'unsure_box' };
    if (player?.airplay && !this.airplayHere(id, player)) return { ok: false, error: 'unsure_box' };
    const conn = this.remoteConn(id, player ?? undefined);
    const run = conn.chain.then(async () => {
      const remote = await conn.ready;
      // Read again after the wait (rule 3): a remote closed meanwhile, or a box now busy, gets nothing.
      if (!remote || conn.closing || this.remotes.get(id) !== conn) return { ok: false as const, error: conn.failure ?? ('no_connection' as const) };
      if (this.remoteBusy(id)) return { ok: false as const, error: 'busy' as const };
      this.remoteIdle(id, conn);
      const said = await remote.press(key, this.limits.askStepMs);
      conn.record.keys[key] = (conn.record.keys[key] ?? 0) + 1;
      conn.record.answers[said === 'closed' ? 'no_answer' : said]++;
      this.saveRemote(id, conn);
      if (said === 'closed') {
        this.closeRemote(id, 'the box closed the connection', true);
        return { ok: false as const, error: 'no_connection' as const };
      }
      this.remoteIdle(id, conn);
      return said === 'answered' ? { ok: true as const } : { ok: false as const, error: said };
    });
    conn.chain = run.catch(() => {});
    return run.catch(() => ({ ok: false as const, error: 'no_connection' as const }));
  }
  /** The page closed the remote (or left): the session is stopped and the connection closed. */
  remoteClose(id: string): { ok: true } {
    this.closeRemote(id, 'closed by the page', false);
    return { ok: true };
  }
  /** The box's remote connection, made when there is none. Its record is saved first (rule 1). */
  private remoteConn(id: string, player?: RemotePlayer): RemoteConn {
    const had = this.remotes.get(id);
    // A connection made for the card, or for another player, is not proved to be the box this player is: a new one.
    if (had && player && (had.player?.id !== player.id || had.player.address !== player.address)) this.closeRemote(id, 'opened for another player', true);
    else if (had) {
      this.remoteIdle(id, had);
      return had;
    }
    this.endRead(id, 'the remote was opened');
    const conn: RemoteConn = { turn: this.turns.get(id) ?? 0, ...(player ? { player } : {}), record: { openedAt: this.now(), closedAt: null, end: null, keys: {}, answers: { answered: 0, refused: 0, no_answer: 0 }, steps: [] }, link: null, ready: Promise.resolve(null), chain: Promise.resolve(), idle: null, closing: false };
    this.remotes.set(id, conn);
    this.saveRemote(id, conn);
    this.log('the remote of a box: opened');
    conn.ready = this.connectRemote(id, conn).catch(() => null);
    this.remoteIdle(id, conn);
    return conn;
  }
  private remoteTrace(conn: RemoteConn): (line: string) => void {
    return (line) => {
      conn.record.steps.push(line);
      if (conn.record.steps.length > KEPT_STEPS) conn.record.steps.shift();
    };
  }
  /** A minute without a key closes the remote (rule 7: nothing is held open for ever). */
  private remoteIdle(id: string, conn: RemoteConn): void {
    if (conn.idle) clearTimeout(conn.idle);
    conn.idle = setTimeout(() => {
      if (this.remotes.get(id) === conn) this.closeRemote(id, 'no key for a minute', false);
    }, this.limits.remoteIdleMs);
    conn.idle.unref?.();
  }
  private async connectRemote(id: string, conn: RemoteConn): Promise<RemoteSession | null> {
    const trace = this.remoteTrace(conn);
    const gone = () => conn.closing || this.remotes.get(id) !== conn || (this.turns.get(id) ?? 0) !== conn.turn || !this.keys()[id];
    const until = this.now() + this.limits.remoteOpenMs;
    let ready = false;
    // The opening has a limit of its own: at its end the connection is closed, whatever is waited for (rule 7).
    const timer = setTimeout(() => {
      if (ready || gone()) return;
      trace('the connection was not ready in time');
      this.closeRemote(id, 'could not connect', true);
    }, this.limits.remoteOpenMs);
    timer.unref?.();
    const failed = (why: string) => {
      trace(why);
      this.closeRemote(id, 'could not connect', true);
      return null;
    };
    try {
      await this.freshLook();
      // Bound to a player: its address must belong to exactly this box in a look under a minute old (W-1).
      if (conn.player && !conn.player.airplay && (!this.seen || this.now() - this.seen.at >= this.limits.remoteMatchMs)) await this.look();
      await this.remoteGone(id);
      if (gone()) return null;
      // A film sent straight to this box: still going on after the waits (rule 3), else the remote is not for it.
      if (conn.player?.airplay && !this.airplayHere(id, conn.player)) {
        conn.failure = 'unsure_box';
        trace('the film sent straight to the box is no longer playing: not connected');
        this.closeRemote(id, 'could not tell which box plays', true);
        return null;
      }
      if (conn.player && !conn.player.airplay && this.pairedAt(conn.player.address) !== id) {
        conn.failure = 'unsure_box';
        trace('the Apple TV that plays could not be told for certain: not connected');
        this.closeRemote(id, 'could not tell which box plays', true);
        return null;
      }
      const box = this.boxOf(id);
      const credentials = this.keys()[id];
      if (!box || !box.port || !box.addresses.length || !credentials) return failed(box ? 'the box did not say where its Companion link is' : 'the box did not answer the look');
      const link = await this.open(box);
      if (!link) return failed('could not connect to the box');
      if (gone()) {
        link.close();
        return null;
      }
      conn.link = link;
      trace('connected');
      const keys = await pairVerify(link, credentials, Math.min(this.limits.stepMs, Math.max(1, until - this.now())), trace);
      if (gone()) return null;
      const remote = await RemoteSession.open(link, keys, whoOf(credentials), { stepMs: this.limits.askStepMs, until }, trace, () => this.now());
      if (gone()) return null;
      ready = true;
      return remote;
    } catch {
      return gone() ? null : failed('the keys were not taken');
    } finally {
      clearTimeout(timer);
    }
  }
  /**
   * Closes the box's remote, saying why. A hard close (an order, a check, a pairing, Forget, Core stopping, a
   * connection that failed) drops the connection at once, so the box never has two. Else the keys under way end
   * first and the session is stopped, two seconds at most each.
   */
  private closeRemote(id: string, why: string, hard: boolean): void {
    const conn = this.remotes.get(id);
    if (!conn) return;
    this.remotes.delete(id);
    conn.closing = true;
    if (conn.idle) clearTimeout(conn.idle);
    conn.record.closedAt = this.now();
    conn.record.end = why;
    this.saveRemote(id, conn);
    this.log(`the remote of a box: ${why}`);
    const trace = this.remoteTrace(conn);
    const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms).unref?.())]);
    const end = async () => {
      if (!hard) {
        await within(conn.chain, 2000);
        const remote = await within(conn.ready, 2000);
        if (remote) await remote.close(2000);
      }
      if (conn.link) {
        conn.link.takeNotes().forEach(trace);
        conn.link.close();
        trace('closed');
      }
      this.saveRemote(id, conn);
    };
    if (hard) conn.link?.close();
    const ended: Promise<void> = end()
      .catch(() => conn.link?.close())
      .then(() => within(conn.link?.closed ?? Promise.resolve(), 2000))
      // A moment for the box to see the end too, before the next connection to it comes.
      .then(() => (conn.link ? new Promise<void>((r) => setTimeout(r, 100).unref?.()) : undefined))
      .then(() => {
        if (this.remoteEnds.get(id) === ended) this.remoteEnds.delete(id);
      });
    this.remoteEnds.set(id, ended);
  }
  /** Waits until a remote of this box that is being closed has closed its connection (two seconds at most each step). */
  private async remoteGone(id: string): Promise<void> {
    const ended = this.remoteEnds.get(id);
    if (ended) await Promise.race([ended, new Promise<void>((r) => setTimeout(r, 5000).unref?.())]);
  }
  /** The remote's record, saved only while the box it was opened for is still paired (the same pairing). */
  private saveRemote(id: string, conn: RemoteConn): void {
    try {
      if (!this.records().some((r) => r.id === id) || (this.turns.get(id) ?? 0) !== conn.turn) return;
      this.d.state.set('appletv.remote', { ...(this.d.state.get<Record<string, RemoteRecord>>('appletv.remote') ?? {}), [id]: { ...conn.record, keys: { ...conn.record.keys }, answers: { ...conn.record.answers }, steps: [...conn.record.steps] } });
    } catch {
      /* the log still says it */
    }
  }
  /** A remote found open at the start: a crash cut it, and its connection went with Core. Closed as that; nothing is sent. */
  private closeCutRemotes(): void {
    try {
      const all = this.d.state.get<Record<string, RemoteRecord>>('appletv.remote') ?? {};
      const cut = Object.keys(all).filter((id) => all[id] && all[id].closedAt == null);
      if (!cut.length) return;
      const now = this.now();
      this.d.state.set('appletv.remote', { ...all, ...Object.fromEntries(cut.map((id) => [id, { ...all[id], closedAt: now, end: 'cut by a restart' }])) });
    } catch {
      /* read again at the next start */
    }
  }
  /**
   * The box at a player's address, by the look Core holds: the one box of that look that gave the address, when it
   * is paired here. Two boxes at one address, or a box nobody paired here at it: none.
   */
  private pairedAt(address: string): string | null {
    const at = (this.seen?.boxes ?? []).filter((b) => b.addresses.includes(address));
    if (at.length !== 1) return null;
    const row = this.matched().rows.find((r) => r.box === at[0]);
    return row && this.paired(row.id) ? row.id : null;
  }
  /**
   * For the list of devices at home (devices-1): a look (shared with any other under way), and every device it found;
   * null when no question could be asked (not a Mac), or it ran out of time.
   */
  async lookForDevices(): Promise<NonNullable<Extract<Look, { asked: true }>['devices']> | null> {
    await this.look();
    const l = this.lastLook;
    return l && l.asked && !l.late && l.devices ? l.devices : null;
  }
  /**
   * Video by AirPlay (tv/airplay/manager.ts): where the box's AirPlay port is, by a fresh look; null when the box is
   * not found at home (or a look found two at its place). Inside Core only: never printed, never kept.
   */
  async airplayTarget(id: string): Promise<{ host: string; port: number } | null> {
    await this.freshLook();
    const box = this.boxOf(id);
    // An IPv4 address first: the film's address on Core is built from the one the box is reached on.
    const host = box?.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? box?.addresses[0];
    return box && host ? { host, port: box.airplayPort || 7000 } : null;
  }
  /**
   * Video by AirPlay: the box woken first through its remote link (the order "wake", as its card's button), and
   * waited for within the order's own limit. `not_paired`: no remote link here to wake it with.
   */
  async wakeForAirPlay(id: string): Promise<'awake' | 'not_paired' | 'not_known'> {
    if (!this.paired(id)) return 'not_paired';
    // Awake by Core's own reading of the last five minutes (the card's rule): nothing is sent.
    const p = this.powerNow(id);
    if (p?.state === 'awake' && this.now() - p.at < 5 * 60_000) return 'awake';
    const asked = this.now();
    const r = this.startOrder(id, 'wake');
    if (!r.ok) return 'not_known';
    const end = this.now() + this.limits.askWholeMs + 5000;
    while (this.asks.has(id) && this.now() < end) await new Promise((res) => setTimeout(res, 250).unref?.());
    const act = (this.d.state.get<Record<string, ActTrace>>('appletv.acts') ?? {})[id];
    // Only this wake's own end (an older one says nothing of now).
    return act?.what === 'wake' && act.at >= asked && act.code === 'done' && act.after === 'awake' ? 'awake' : 'not_known';
  }
  /**
   * The card's row of the one box at these addresses, by the last look (devices-2: its AirPlay part on the list of
   * devices at home); null when no box, or two, are there. Inside Core only.
   */
  rowIdAt(addresses: string[]): string | null {
    const rows = this.matched().rows.filter((r) => r.box.addresses.some((a) => addresses.includes(a)));
    return rows.length === 1 ? rows[0].id : null;
  }
  /** Whether a box paired here is at one of these addresses, by the last look (inside Core only). */
  pairedAppleTvAt(addresses: string[]): boolean {
    return addresses.some((a) => this.pairedAt(a) !== null);
  }
  /**
   * The paired box a Plex player is (the mini player's Remote button, P7-8): only Plex for Apple TV, only at an
   * address that exactly one box gave in a look under a minute old, and only when that box is paired here.
   * Otherwise none: a remote shown for the wrong box would steer another TV. While one plays, the look is renewed
   * in the background before it is a minute old (once in half a minute at most).
   */
  boxForPlayer(p: { product?: string; address?: string }): { id: string; name: string | null } | null {
    const m = this.matchOf(p);
    return 'id' in m ? m : null;
  }
  /** The match of `boxForPlayer`, or why it was not made, in plain words with no address (for the report). */
  matchOf(p: { product?: string; address?: string }): { id: string; name: string | null } | { why: string } {
    if (!/apple ?tv|tvos/i.test(p.product ?? '')) return { why: 'not Plex for Apple TV' };
    if (!p.address) return { why: 'Plex gave no address' };
    if (!this.records().some((r) => this.keys()[r.id])) return { why: 'no Apple TV is paired here' };
    const now = this.now();
    const age = this.seen ? now - this.seen.at : Infinity;
    if (age >= this.limits.remoteRenewMs && !this.looking && now - this.matchLookAt >= 30_000) {
      this.matchLookAt = now;
      this.look().catch(() => {});
    }
    if (age >= this.limits.remoteMatchMs) return { why: 'no look under a minute old (one was started)' };
    const at = (this.seen?.boxes ?? []).filter((b) => b.addresses.includes(p.address!));
    if (!at.length) return { why: 'no box gave that address in the last look' };
    if (at.length > 1) return { why: 'two or more boxes gave that address' };
    const id = this.pairedAt(p.address);
    if (!id) return { why: 'the box at that address is not paired here' };
    const box = this.boxOf(id);
    return { id, name: box ? shownName(box.name) : null };
  }

  /**
   * The remote opened from the mini player (W-1): bound to the Plex player that plays. Connects only when a look
   * under a minute old (made now if needed) gives that player's address to exactly this box; the answer waits for
   * that (15 s at most). A player Plex does not know, or not Plex for Apple TV: refused.
   */
  async remoteOpenFor(id: string, player: RemotePlayer | null): Promise<{ ok: true } | { ok: false; error: 'not_paired' | 'busy' | 'unsure_box' | 'no_connection' }> {
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (this.remoteBusy(id)) return { ok: false, error: 'busy' };
    if (!playerFits(player)) return { ok: false, error: 'unsure_box' };
    if (player.airplay && !this.airplayHere(id, player)) return { ok: false, error: 'unsure_box' };
    const conn = this.remoteConn(id, player);
    const remote = await conn.ready;
    return remote ? { ok: true } : { ok: false, error: conn.failure ?? 'no_connection' };
  }

  // --- what the page sees --------------------------------------------------------------------------------------
  list(): AppleTvList {
    const now = this.now();
    const records = this.records();
    const keys = this.keys();
    const askedAll = this.d.state.get<Record<string, AskedRecord>>('appletv.asked') ?? {};
    const actsAll = this.d.state.get<Record<string, ActTrace>>('appletv.acts') ?? {};
    const accountsAll = this.d.state.get<Record<string, { at: number; list: { id: string; name: string }[] }>>('appletv.accounts') ?? {};
    const profileAll = this.d.state.get<Record<string, string>>('appletv.profile') ?? {};
    const lostAll = this.d.state.get<Record<string, number>>('appletv.profileLost') ?? {};
    for (const [id, e] of this.ends) if (now - e.at > this.limits.endShownMs && !(e.retryAt && e.retryAt > now)) this.ends.delete(id);
    const view = (id: string, box: FoundAppleTv | null, rec: AppleTvRecord | null): AppleTvView => {
      const model = box?.models[0] ?? rec?.model ?? null;
      const row = model ? appleTvModel(model) : null;
      const a = this.attempt?.box === id ? this.attempt : null;
      const e = this.ends.get(id);
      const askEnd = this.askEnds.get(id);
      const result = rec?.check?.result;
      return {
        id,
        name: box ? shownName(box.name) : null,
        model,
        kind: row ? { name: row.name, year: row.year } : null,
        found: !!box,
        canPair: !box ? 'not_said' : box.pairing === 'possible' ? 'yes' : box.pairing === 'off' ? 'off' : box.pairing === 'not offered' ? 'not_offered' : 'not_said',
        // Paired means both halves are here: the record and its keys.
        paired: !!rec && !!keys[id],
        pairedAt: rec?.pairedAt ?? null,
        check: rec?.check && result ? { at: rec.check.at, result: result === 'not_this_box' ? 'refused' : result } : null,
        checking: this.checking.has(id),
        asking: this.asks.get(id)?.what === 'ask',
        acting: ((j) => (j && j.what !== 'ask' ? j.what : null))(this.asks.get(id)),
        act: ((t) => (t && typeof t.at === 'number' ? { at: t.at, what: t.what, code: t.code, after: t.after ?? null, ...(t.profile ? { profile: t.profile } : {}), ...(t.wokeFirst ? { wokeFirst: true } : {}) } : null))(rec ? actsAll[id] : undefined),
        power: rec ? (this.powerNow(id) ?? ((p) => (p ? { ...p, source: 'asking' as const } : null))(lastPower(askedAll[id], actsAll[id]))) : null,
        accounts: rec && Array.isArray(accountsAll[id]?.list) ? accountsAll[id].list.map((a) => ({ key: this.accountKey(id, a.id), name: a.name })) : null,
        profile: rec && typeof profileAll[id] === 'string' ? this.accountKey(id, profileAll[id]) : null,
        profileLost: rec && typeof lostAll[id] === 'number' && typeof profileAll[id] !== 'string' ? lostAll[id] : null,
        plexKept: !!rec && askedAll[id]?.plex === 'yes' && typeof askedAll[id]?.plexId === 'string' && isPlexId(askedAll[id].plexId!),
        asked: ((a) => (a && typeof a.at === 'number' ? { at: a.at, power: a.power === 'unknown' ? a.powerAtEnd : a.power, woke: a.power === 'asleep' && a.powerAtEnd === 'awake', plex: a.plex, plexAt: a.plex !== 'unknown' && typeof a.appsAt === 'number' && a.appsAt < a.at ? a.appsAt : null } : null))(rec ? askedAll[id] : undefined),
        ...(askEnd && now - askEnd.at < this.limits.endShownMs ? { askFailed: askEnd.error } : {}),
        pairing: a ? { try: a.token, state: a.state, since: a.since, until: a.until } : null,
        last: e ? { try: e.token, end: e.end, ...(e.error ? { error: e.error } : {}), ...(e.retryAt && e.retryAt > now ? { seconds: Math.ceil((e.retryAt - now) / 1000) } : {}), at: e.at } : null,
      };
    };
    const boxes: AppleTvView[] = [];
    const { rows } = matchBoxes(this.seen?.boxes ?? [], records);
    for (const r of rows) boxes.push(view(r.id, r.box, r.rec));
    // A paired box that did not answer the last look is still listed: silence is not "gone".
    for (const rec of records) if (!rows.some((r) => r.rec === rec)) boxes.push(view(rec.id, null, rec));
    const a = this.attempt;
    return { looking: !!this.looking, lookedAt: this.lookedAt, look: this.lookNote, boxes, pairing: a ? { box: a.box, state: a.state, since: a.since, until: a.until } : null, now };
  }

  /** For State now: counts, fixed words, and which boxes have keys (their names inside Core, never a key). */
  summary(): { found: number | null; lookedAt: number | null; pairing: { state: TryState; since: number; until: number } | null; keys: number; keyIds: string[]; asks: { since: number; until: number; what: AskJob['what'] }[]; remotes: number; reading: boolean } {
    const a = this.attempt;
    const keyIds = this.keyIds();
    return { found: this.seen ? this.seen.boxes.length : null, lookedAt: this.lookedAt, pairing: a ? { state: a.state, since: a.since, until: a.until } : null, keys: keyIds.length, keyIds, asks: [...this.asks.values()].map((j) => ({ since: j.since, until: j.until, what: j.what })), remotes: this.remotes.size, reading: !!this.reading };
  }
  /**
   * For the report (see `PairingSaid` in report.ts), given the boxes of the report's own look: fixed words only. The
   * steps of the last try and the last check are the trace lines: message names and the shapes of what they held.
   */
  said(found: Marked[]): { of: (box: Marked) => string; rest: string[] } {
    const records = this.records();
    const keys = this.keys();
    const { rows } = matchBoxes(found, records);
    const recOf = (box: Marked) => rows.find((r) => r.box === box)?.rec ?? null;
    const rest: string[] = [];
    const silent = records.filter((r) => !rows.some((row) => row.rec === r));
    if (silent.length) rest.push(`Paired here and not among the answers of this look: ${silent.length} (silence says nothing about them)`);
    for (const r of silent) rest.push(`     a paired Apple TV${r.model && /^AppleTV\d{1,3},\d{1,2}$/.test(r.model) ? ` (${r.model})` : ''} · ${recordWords(r, !!keys[r.id])}`);
    const stray = Object.keys(keys).filter((id) => !records.some((r) => r.id === id)).length;
    if (stray) rest.push(`Keys with no record beside them: ${stray} (never used)`);
    const a = this.attempt;
    if (a) rest.push(`A pairing is in progress now: ${TRY_WORDS[a.state]}, for ${Math.round((this.now() - a.since) / 1000)} s`);
    // A stored line is printed only when it is plain text of a line's length without a long run of hex. One that is
    // not is said as left out, with its length: a message that was sent never vanishes from a report without a word.
    const steps = (list: unknown) =>
      (Array.isArray(list) ? list : [])
        .slice(-KEPT_STEPS)
        .map((l) => (typeof l === 'string' && /^[\x20-\x7e]{1,200}$/.test(l) && !/[0-9a-f]{12,}/i.test(l) ? `     ${l}` : `     (a line not printed: ${typeof l === 'string' ? `${l.length} letters` : 'not text'})`));
    const t = this.d.state.get<LastTry>('appletv.lastTry');
    if (t && typeof t.at === 'number') {
      const end = typeof t.end === 'string' && /^[a-z_ ]{1,40}$/.test(t.end) ? t.end : 'not known';
      // "in progress" with no try in memory: Core restarted in the middle, and the try ended there.
      rest.push(`The last pairing try (started ${day(t.at)} UTC): ${end === 'in progress' && !a ? 'cut off by a restart of Core' : `ended: ${end}`}`, ...steps(t.steps));
    } else rest.push('The last pairing try: none yet');
    const c = this.d.state.get<{ at?: number; result?: CheckResult; steps?: string[] }>('appletv.lastCheck');
    // A check is made only when the owner asks (or right after a pairing): an old one is no fault.
    if (c && typeof c.at === 'number') rest.push(`The last check of a paired box's keys (${day(c.at)} UTC; a check is made only on the owner's tap): ${CHECK_WORDS[c.result as CheckResult] ?? 'not known'}`, ...steps(c.steps));
    // The last asking (the owner's "Ask the Apple TV"): its trace is the product of that tap.
    // It is kept per box, and printed under the number the box has in the list above (never its name), with what
    // kind of box it is, so that the askings of a home's boxes can be told apart.
    if (this.asks.size) rest.push(`A box is being asked now (${this.asks.size}), for ${Math.round((this.now() - Math.min(...[...this.asks.values()].map((j) => j.since))) / 1000)} s`);
    const traces = this.d.state.get<Record<string, AskTrace>>('appletv.asks') ?? {};
    const asking = (who: string, q: AskTrace) => {
      const says = typeof q.says === 'string' && /^[A-Za-z0-9 ,.·]{1,40}$/.test(q.says) ? `${q.says}; ` : '';
      rest.push(`The last asking of ${who} (${says}${day(q.at)} UTC; only on the owner's tap): ended: ${typeof q.end === 'string' && /^[a-z_ ]{1,40}$/.test(q.end) ? q.end : 'not known'}`, ...steps(q.steps));
    };
    found.forEach((box, n) => {
      const q = traces[recOf(box)?.id ?? ''];
      if (q && typeof q.at === 'number') asking(`box ${n + 1}`, q);
    });
    for (const r of silent) if (traces[r.id] && typeof traces[r.id].at === 'number') asking('a paired box that did not answer this look', traces[r.id]);
    // The last order of EACH kind of each box (slice 3), the same way: the order's name first. A box ordered only by
    // a version that kept one order per box has that one.
    const byKind = this.d.state.get<Record<string, Partial<Record<OrderKind, ActTrace>>>>('appletv.ordersByKind') ?? {};
    const lastOne = this.d.state.get<Record<string, ActTrace>>('appletv.acts') ?? {};
    const ordersOf = (id: string): ActTrace[] => {
      const kinds = byKind[id] ?? {};
      const list = (['wake', 'sleep', 'plex', 'play'] as const).map((k) => kinds[k]).filter((q): q is ActTrace => !!q && typeof q.at === 'number');
      return list.length ? list : lastOne[id] && typeof lastOne[id].at === 'number' ? [lastOne[id]] : [];
    };
    // How many profiles each box has, and whether one is chosen for Plex: a count and a yes or no, never a name.
    const accountsAll = this.d.state.get<Record<string, { list?: unknown[] }>>('appletv.accounts') ?? {};
    const chosen = this.d.state.get<Record<string, string>>('appletv.profile') ?? {};
    const profiles = (who: string, id: string) => {
      const n = Array.isArray(accountsAll[id]?.list) ? accountsAll[id].list!.length : null;
      if (n !== null || chosen[id]) rest.push(`Profiles of ${who}: ${n === null ? 'not known' : `${n} known`} (names never printed); one chosen for Plex: ${chosen[id] ? 'yes' : 'no'}`);
    };
    found.forEach((box, n) => {
      const rid = recOf(box)?.id;
      if (rid) profiles(`box ${n + 1}`, rid);
    });
    const ordered = (who: string, q: ActTrace) => {
      const says = typeof q.says === 'string' && /^[A-Za-z0-9 ,.·]{1,40}$/.test(q.says) ? `${q.says}; ` : '';
      rest.push(`The last order to ${who} (${ORDER_NAMES[q.what] ?? 'not known'}; ${says}${day(q.at)} UTC; only on the owner's tap): ended: ${typeof q.end === 'string' && /^[a-z_ ]{1,40}$/.test(q.end) ? q.end : 'not known'}`, ...steps(q.steps));
    };
    found.forEach((box, n) => {
      for (const q of ordersOf(recOf(box)?.id ?? '')) ordered(`box ${n + 1}`, q);
    });
    for (const r of silent) for (const q of ordersOf(r.id)) ordered('a paired box that did not answer this look', q);
    // Every play of each box (the last five, newest last), each with its trace: one report shows every try.
    const playsAll = this.d.state.get<Record<string, ActTrace[]>>('appletv.plays') ?? {};
    const played = (who: string, q: ActTrace) => {
      const says = typeof q.says === 'string' && /^[A-Za-z0-9 ,.·]{1,40}$/.test(q.says) ? `${q.says}; ` : '';
      // Play by Search: how far it went, in fixed words, and how long the whole order took.
      const reached = Array.isArray(q.reached) ? q.reached.filter((r) => typeof r === 'string' && /^[a-z ()0-9:]{1,60}$/.test(r)) : [];
      const took = typeof q.endedAt === 'number' ? `; took ${Math.round((q.endedAt - q.at) / 1000)} s` : '';
      rest.push(`A play order to ${who} (${says}${day(q.at)} UTC; only on the owner's tap): ended: ${typeof q.end === 'string' && /^[a-z_ ]{1,40}$/.test(q.end) ? q.end : 'not known'}${took}${reached.length ? `; reached: ${reached.join(', ')}` : ''}`, ...steps(q.steps));
    };
    const playsOf = (id: string) => (Array.isArray(playsAll[id]) ? playsAll[id] : []).filter((q) => q && typeof q.at === 'number');
    found.forEach((box, n) => {
      for (const q of playsOf(recOf(box)?.id ?? '')) played(`box ${n + 1}`, q);
    });
    for (const r of silent) for (const q of playsOf(r.id)) played('a paired box that did not answer this look', q);
    // The page's last power read of each box (P3): how it ended, and its trace.
    const reads = this.d.state.get<Record<string, { at?: number; end?: string; steps?: string[] }>>('appletv.powerReads') ?? {};
    const readLine = (who: string, q: { at?: number; end?: string; steps?: string[] }) =>
      rest.push(`The last power read for the page of ${who} (${day(q.at!)} UTC; never sends anything but the power question): ended: ${typeof q.end === 'string' && /^[A-Za-z ]{1,40}$/.test(q.end) ? q.end : 'not known'}`, ...steps(q.steps));
    found.forEach((box, n) => {
      const q = reads[recOf(box)?.id ?? ''];
      if (q && typeof q.at === 'number') readLine(`box ${n + 1}`, q);
    });
    for (const r of silent) if (reads[r.id] && typeof reads[r.id].at === 'number') readLine('a paired box that did not answer this look', reads[r.id]);
    // The remote's last use of each box (P7-9): the keys by name and count, the answers, how it ended, its trace.
    const remotes = this.d.state.get<Record<string, RemoteRecord>>('appletv.remote') ?? {};
    const remoteLine = (who: string, q: RemoteRecord) => {
      const keys = Object.entries(q.keys ?? {}).filter(([k, n]) => isRemoteKey(k) && typeof n === 'number' && Number.isInteger(n)).map(([k, n]) => `${k} x${n}`).join(', ') || 'none';
      const a = q.answers ?? ({} as RemoteRecord['answers']);
      const count = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) ? n : 0);
      const end = q.closedAt == null ? 'open now' : `ended: ${typeof q.end === 'string' && /^[A-Za-z ]{1,40}$/.test(q.end) ? q.end : 'not known'}`;
      rest.push(`The remote of ${who} (opened ${day(q.openedAt)} UTC; only on the owner's taps): keys ${keys}; answered ${count(a.answered)}, refused ${count(a.refused)}, no answer ${count(a.no_answer)}; ${end}`, ...steps(q.steps));
    };
    found.forEach((box, n) => {
      const q = remotes[recOf(box)?.id ?? ''];
      if (q && typeof q.openedAt === 'number') remoteLine(`box ${n + 1}`, q);
    });
    for (const r of silent) if (remotes[r.id] && typeof remotes[r.id].openedAt === 'number') remoteLine('a paired box that did not answer this look', remotes[r.id]);
    // A trace kept by the version before traces were kept per box: printed as it is until an asking replaces it.
    const old = this.d.state.get<{ at?: number; end?: string; steps?: string[] }>('appletv.lastAsk');
    if (old && typeof old.at === 'number' && Array.isArray(old.steps) && !Object.keys(traces).length) asking('a paired box (kept before askings were kept per box)', old as AskTrace);
    return {
      of: (box) => {
        const rec = recOf(box);
        return rec ? recordWords(rec, !!keys[rec.id]) : 'paired here: no';
      },
      rest,
    };
  }

  // --- pairing -------------------------------------------------------------------------------------------------
  /**
   * The owner tapped "Pair". Answers at once; the box is asked in the background and then shows a code.
   * THE ONLY PLACE that makes a TV show anything.
   */
  startPair(id: string): { ok: true; try: string; state: TryState; joined: boolean } | { ok: false; error: 'busy_other' | 'not_found' | 'pairing_off' | 'wait' | 'asking_now'; seconds?: number } {
    const a = this.attempt;
    if (a) return a.box === id ? { ok: true, try: a.token, state: a.state, joined: true } : { ok: false, error: 'busy_other' };
    // A box that is being asked something has its connection in use: thirty seconds at most.
    if (this.asks.has(id)) return { ok: false, error: 'asking_now' };
    const box = this.boxOf(id);
    // A box nobody saw in a look cannot be asked: its address is not known (none is ever stored).
    if (!box && !this.records().some((r) => r.id === id)) return { ok: false, error: 'not_found' };
    if (box?.pairing === 'off') return { ok: false, error: 'pairing_off' };
    const now = this.now();
    const wait = this.ends.get(id)?.retryAt;
    if (wait && wait > now) return { ok: false, error: 'wait', seconds: Math.ceil((wait - now) / 1000) };
    this.closeRemote(id, 'a pairing began', true);
    this.endRead(id, 'a pairing began');
    const t: Try = { box: id, token: crypto.randomBytes(4).toString('hex'), state: 'asking', since: now, until: now + this.limits.askMs, startedAt: now, model: box?.models[0] ?? null, marks: [], host: null, link: null, asked: null, timer: null, steps: [] };
    this.attempt = t;
    this.ends.delete(id);
    this.saveTry(t, 'in progress');
    this.log('started');
    // The whole asking has one limit of its own, whatever the steps inside it do.
    t.timer = setTimeout(() => this.fail(t, 'box_no_answer'), this.limits.askMs);
    this.ask(t).catch(() => this.fail(t, 'garbage'));
    return { ok: true, try: t.token, state: t.state, joined: false };
  }

  private trace(t: Try): (line: string) => void {
    return (line) => {
      if (t.steps.length < 200) t.steps.push(line);
    };
  }

  private async open(box: FoundAppleTv): Promise<CompanionLink | null> {
    if (!box.port) return null;
    // The usual kind of address first; an address that works only on one network port of the Mac is left out.
    const order = [...box.addresses.filter((a) => !a.includes(':')), ...box.addresses.filter((a) => a.includes(':') && !a.startsWith('fe80'))].slice(0, 2);
    for (const address of order) {
      try {
        return await this.connect(address, box.port, this.limits.connectMs);
      } catch {
        /* the next address */
      }
    }
    return null;
  }

  private async ask(t: Try): Promise<void> {
    const trace = this.trace(t);
    await this.freshLook();
    if (this.attempt !== t) return;
    const box = this.boxOf(t.box);
    if (!box) {
      trace('the box did not answer the look');
      return this.fail(t, 'not_found');
    }
    t.model = box.models[0] ?? t.model;
    // The box that is about to show the code, by what it says of itself right now.
    t.marks = [...box.marks];
    t.host = box.hostMark;
    if (!box.port || !box.addresses.length) {
      trace(`the box did not say ${box.port ? 'where it is' : 'where its Companion link listens'}`);
      return this.fail(t, 'box_no_answer');
    }
    await this.remoteGone(t.box);
    if (this.attempt !== t) return;
    const link = await this.open(box);
    // Cancelled, timed out or replaced while connecting: this connection belongs to nobody.
    if (this.attempt !== t) return link?.close();
    if (!link) {
      trace('could not connect to the box');
      return this.fail(t, 'box_no_answer');
    }
    trace('connected');
    t.link = link;
    link.onEnd = (why) => {
      if (this.attempt !== t) return;
      trace(why === 'closed' ? 'the box closed the connection' : 'what the box sent is not the protocol: the connection was dropped');
      link.takeNotes().forEach(trace);
      this.fail(t, why);
    };
    let asked: SetupAsked;
    try {
      asked = await pairSetupAsk(link, this.limits.stepMs, trace);
    } catch (err) {
      return this.fail(t, err instanceof PairError ? err.code : 'garbage', err instanceof PairError ? err.seconds : undefined);
    }
    if (this.attempt !== t) return link.close();
    if (t.timer) clearTimeout(t.timer);
    const now = this.now();
    t.asked = asked;
    t.state = 'code';
    t.since = now;
    t.until = now + this.limits.codeMs;
    t.timer = setTimeout(() => {
      trace('no code was typed in time');
      this.fail(t, 'took_too_long');
    }, this.limits.codeMs);
    this.saveTry(t, 'in progress');
    this.log('the code is on the TV');
  }

  /** The code the owner read off the TV. Answers at once; the proving runs in the background. */
  sendCode(id: string, token: string | undefined, code: string): { ok: true; state: TryState } | { ok: false; error: 'gone' | 'bad_code' | 'already' | 'not_ready' } {
    const t = this.attempt;
    if (!t || t.box !== id || (token && t.token !== token)) return { ok: false, error: 'gone' };
    if (!/^\d{4}$/.test(code)) return { ok: false, error: 'bad_code' };
    if (t.state === 'verifying') return { ok: false, error: 'already' };
    if (t.state !== 'code' || !t.link || !t.asked) return { ok: false, error: 'not_ready' };
    if (t.timer) clearTimeout(t.timer);
    const now = this.now();
    t.state = 'verifying';
    t.since = now;
    t.until = now + this.limits.verifyMs;
    t.timer = setTimeout(() => this.fail(t, 'box_no_answer'), this.limits.verifyMs);
    this.finish(t, t.link, t.asked, code).catch(() => this.fail(t, 'garbage'));
    return { ok: true, state: t.state };
  }

  private async finish(t: Try, link: CompanionLink, asked: SetupAsked, code: string): Promise<void> {
    const trace = this.trace(t);
    let credentials: AppleTvCredentials;
    try {
      ({ credentials } = await pairSetupFinish(link, asked, code, 'CineHarbor', this.limits.stepMs, trace));
    } catch (err) {
      return this.fail(t, err instanceof PairError ? err.code : 'garbage', err instanceof PairError ? err.seconds : undefined);
    }
    // The try was ended meanwhile by its own limit: the box may now list us, we keep nothing. (Said in the trace.)
    if (this.attempt !== t) return;
    let id = t.box;
    try {
      const records = this.records();
      const keys = this.keys();
      const rec = records.find((r) => r.id === t.box) ?? null;
      // Is the box that showed the code the box of the row's record? Yes when it shares a mark of its own
      // identifiers with it, or says the very identifier the old keys were made with. A box that merely goes by
      // the record's host name is another box: its pairing gets a record of its own, and the old one is left as it is.
      const strong = !!rec && rec.marks.some((m) => t.marks.includes(m));
      const same = !!rec && keys[rec.id]?.boxId === credentials.boxId;
      if (rec && keys[rec.id] && !strong && !same) {
        const own = t.marks[0] ?? t.host;
        id = own && own !== rec.id && !records.some((r) => r.id === own) ? own : crypto.randomBytes(6).toString('hex');
        trace('the box that showed the code is not the one this row was paired with: filed as a box of its own');
      }
      const before = id === t.box ? rec : null;
      const marks = before && (strong || same) ? [...new Set([...before.marks, ...t.marks])] : [...t.marks];
      const made: AppleTvRecord = { id, marks: marks.slice(0, 8), host: t.host, model: t.model ?? before?.model ?? null, pairedAt: this.now() };
      // The keys first, in one write of the whole value read just now (nothing is awaited in between); then the record.
      this.d.secrets.set({ appleTvPairings: JSON.stringify({ ...keys, [id]: credentials }) });
      this.d.state.set('appletvs', [...records.filter((r) => r.id !== id), made]);
      // What was said under the old keys goes with them: a box paired again was often reset (and has no Plex any
      // more, and other profiles), and a row taken by another box must not hand it the old box's answers, traces,
      // profiles or the profile chosen for it. The owner asks again.
      this.dropBox(id);
    } catch {
      trace('the keys could not be saved');
      return this.fail(t, 'store_failed');
    }
    trace('paired: the keys are saved');
    this.attempt = null;
    if (t.timer) clearTimeout(t.timer);
    link.onEnd = null;
    link.close();
    this.turns.set(id, (this.turns.get(id) ?? 0) + 1);
    this.ends.set(t.box, { token: t.token, end: 'paired', at: this.now() });
    if (id !== t.box) this.ends.set(id, { token: t.token, end: 'paired', at: this.now() });
    this.saveTry(t, 'paired');
    this.log('paired');
    // The proof that the keys work, on a connection of its own, while the owner is still in front of the TV.
    // Nothing shows on the TV.
    this.check(id).catch(() => {});
  }

  private fail(t: Try, error: TryFail, seconds?: number): void {
    if (this.attempt !== t) return;
    this.attempt = null;
    if (t.timer) clearTimeout(t.timer);
    if (t.link) {
      t.link.onEnd = null;
      t.link.close();
    }
    const now = this.now();
    // What the box sent that nobody asked for (keep-alives while the code waited, an answer in another kind of frame).
    if (t.link) t.steps.push(...t.link.takeNotes());
    t.steps.push(`ended: ${error}${error === 'wait' && seconds ? ` (${seconds} s)` : ''}`);
    this.ends.set(t.box, { token: t.token, end: 'failed', error, at: now, ...(error === 'wait' ? { retryAt: now + (seconds ?? 60) * 1000 } : {}) });
    this.saveTry(t, error);
    this.log(`failed: ${error}`);
  }

  /** The owner's Cancel. Not while the code is being proven (that takes seconds and ends by itself). */
  cancel(id: string): { ok: boolean; error?: 'already' } {
    const t = this.attempt;
    if (!t || t.box !== id) return { ok: true };
    if (t.state === 'verifying') return { ok: false, error: 'already' };
    this.attempt = null;
    if (t.timer) clearTimeout(t.timer);
    if (t.link) {
      t.link.onEnd = null;
      t.link.close();
    }
    t.steps.push('cancelled by the owner');
    this.ends.set(id, { token: t.token, end: 'cancelled', at: this.now() });
    this.saveTry(t, 'cancelled');
    this.log('cancelled');
    return { ok: true };
  }

  /**
   * The owner's Forget: the keys go first, then the record. The box itself still lists CineHarbor until removed
   * there. When a store cannot be written it says so in a fixed word (never the store's own message); what a
   * failed Forget left half done, the next Forget finishes.
   */
  forget(id: string): { ok: boolean; error?: 'already' | 'store_failed' } {
    this.closeRemote(id, 'the box was forgotten', true);
    this.endRead(id, 'the box was forgotten');
    if (this.attempt?.box === id) {
      const c = this.cancel(id);
      if (!c.ok) return c;
    }
    try {
      const keys = this.keys();
      delete keys[id];
      this.d.secrets.set({ appleTvPairings: Object.keys(keys).length ? JSON.stringify(keys) : '' });
      this.d.state.set('appletvs', this.records().filter((r) => r.id !== id));
    } catch {
      this.log('forget: a store could not be written');
      return { ok: false, error: 'store_failed' };
    }
    this.turns.set(id, (this.turns.get(id) ?? 0) + 1);
    this.ends.delete(id);
    this.askEnds.delete(id);
    try {
      // Everything of the box goes with its pairing: what it said, its traces, its profiles and the one chosen.
      this.dropBox(id);
    } catch {
      /* a trace of a box that is no longer paired is printed nowhere */
    }
    // An asking of this box that is going on ends here: its connection is closed, and it asks nothing more.
    const asking = this.asks.get(id);
    if (asking) {
      asking.off = true;
      asking.link?.close();
    }
    this.log('forgotten');
    return { ok: true };
  }

  // --- the check that the keys still work ------------------------------------------------------------------------
  /**
   * Pair-verify with a paired box: nothing shows on the TV, but the box is contacted, and a sleeping one may wake.
   * So it runs only when the owner asked: by "Check the connection" (`startCheck`), right after a pairing, and
   * by the later steps before they use the link. Never by a timer. One at a time per pairing: a second call for
   * the same pairing joins the first; a new pairing's check never joins a check of the keys it replaced.
   * A refusal is asked about once more a minute later before it is written down.
   */
  check(id: string): Promise<CheckResult | 'not_paired'> {
    if (!this.records().some((r) => r.id === id)) return Promise.resolve('not_paired');
    const turn = this.turns.get(id) ?? 0;
    const flying = this.checking.get(id);
    if (flying && flying.turn === turn) return flying.run;
    this.closeRemote(id, 'a check began', true);
    this.endRead(id, 'a check began');
    const mine = {
      turn,
      run: this.checkOnce(id, turn)
        .catch((): CheckResult => 'unclear')
        .finally(() => {
          if (this.checking.get(id) === mine) this.checking.delete(id);
        }),
    };
    this.checking.set(id, mine);
    return mine.run;
  }
  /** The owner's "Check the connection". Answers at once; the list says when the check has ended. */
  startCheck(id: string): { ok: boolean; error?: 'not_paired' | 'busy' } {
    if (!this.records().some((r) => r.id === id) || !this.keys()[id]) return { ok: false, error: 'not_paired' };
    // A pairing in progress has the box to itself.
    if (this.attempt) return { ok: false, error: 'busy' };
    if (this.asks.has(id)) return { ok: false, error: 'busy' };
    this.check(id).catch(() => {});
    return { ok: true };
  }

  // --- asking a box (the first use of the paired link) ---------------------------------------------------------
  /**
   * The owner's "Ask the Apple TV": is it awake, and is Plex on it. Changes nothing on the box and shows nothing
   * on its TV; it does contact the box, so it runs only on this tap. Answers at once; the work runs behind a job
   * that is saved before the box is reached. One at a time per box: a second tap is refused, and so is a tap while
   * the box is being paired or its keys checked.
   */
  startAsk(id: string): { ok: boolean; error?: 'not_paired' | 'busy' | 'store_failed' } {
    return this.startJob(id, 'ask') as { ok: boolean; error?: 'not_paired' | 'busy' | 'store_failed' };
  }
  /**
   * The owner's orders (slice 2): wake, put to sleep, open Plex. Each only on the owner's own tap, behind a job saved
   * before the box is reached, one job per box (a second tap is refused), and never sent again by itself: a job a
   * restart cut off is closed as that. "Open Plex" needs the bundle id the box itself listed at an asking: with none
   * kept, it is refused (`ask_first`) and nothing is sent.
   */
  startOrder(id: string, what: OrderKind): { ok: boolean; error?: 'not_paired' | 'busy' | 'store_failed' | 'ask_first' | 'bad_order' } {
    // Play goes by `startPlay` (it needs its item).
    if (what !== 'wake' && what !== 'sleep' && what !== 'plex') return { ok: false, error: 'bad_order' };
    if (what === 'plex' && this.records().some((r) => r.id === id) && this.keys()[id]) {
      const kept = (this.d.state.get<Record<string, AskedRecord>>('appletv.asked') ?? {})[id];
      if (kept?.plex !== 'yes' || typeof kept.plexId !== 'string' || !isPlexId(kept.plexId)) return { ok: false, error: 'ask_first' };
    }
    return this.startJob(id, what);
  }
  /**
   * Play a title on the box (A1 to A4): on the owner's tap on a title's page. One order of the box like the others:
   * saved with its item before the box is reached, one per box, never sent again after a restart. Needs Plex's id
   * from an asking, as Open Plex does.
   */
  startPlay(id: string, item: PlayItem): { ok: boolean; since?: number; error?: 'not_paired' | 'busy' | 'store_failed' | 'ask_first' | 'bad_item' } {
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (!/^\d{1,12}$/.test(item.ratingKey) || !/^[0-9a-f]{8,64}$/i.test(item.server) || (item.kind !== 'movie' && item.kind !== 'episode')) return { ok: false, error: 'bad_item' };
    const kept = (this.d.state.get<Record<string, AskedRecord>>('appletv.asked') ?? {})[id];
    if (kept?.plex !== 'yes' || typeof kept.plexId !== 'string' || !isPlexId(kept.plexId)) return { ok: false, error: 'ask_first' };
    const r = this.startJob(id, 'play', { ratingKey: item.ratingKey, server: item.server, kind: item.kind, ...(item.checks ? { checks: item.checks } : {}), ...(item.fromStart === true ? { fromStart: true } : {}), ...(item.takeOver === 'stop' || item.takeOver === 'continue' || item.takeOver === 'replace' ? { takeOver: item.takeOver } : {}) });
    // The order's own time by Core's clock: the page knows by it which ended order is this one.
    return r.ok ? { ok: true, since: this.asks.get(id)?.since ?? this.now() } : r;
  }
  /** The box's rotation of the link forms (L2): the first is this tap's. A box with none (or an old one): a, b, c, d. */
  private linkOrder(id: string): string[] {
    const kept = (this.d.state.get<Record<string, { order?: unknown }>>('appletv.linkForms') ?? {})[id]?.order;
    const ok = Array.isArray(kept) && kept.length === LINK_FORMS.length && LINK_FORMS.every((f) => kept.includes(f));
    return ok ? [...(kept as string[])] : [...LINK_FORMS];
  }
  /** After a tap (L2, L3): a form that played this item stays first; any other end sends it to the end of the rotation. */
  private keepLinkForm(id: string, form: string, played: boolean): void {
    try {
      const order = this.linkOrder(id).filter((f) => f !== form);
      const all = { ...(this.d.state.get<Record<string, unknown>>('appletv.linkForms') ?? {}) };
      all[id] = { order: played ? [form, ...order] : [...order, form] };
      this.d.state.set('appletv.linkForms', all);
    } catch {
      /* the next tap uses the same form */
    }
  }
  /**
   * After a link the box took (A3): Plex's sessions, read every `watchEveryMs` for `watchMs` at most, for a session
   * of this item from the box's own player (matched as the mini player's remote is, never a guess). Seen: the box is
   * playing it; not seen within the time: said as that, never as playing.
   */
  private plexSessions: () => Promise<PlexSession[] | null> = () => this.d.sessions?.() ?? Promise.resolve(null);
  /** The path to the screen (tests replace it). */
  private walkPath: (id: string) => Promise<unknown> = (id) => this.d.path?.(id) ?? Promise.resolve(null);
  private pathSet: (id: string) => boolean = (id) => this.d.hasPath?.(id) ?? false;
  /** Play's way (tests of the link way set it), the title as Plex knows it, and Search's waits (tests make them short). */
  private playBy: 'search' | 'link' = PLAY_BY;
  private itemTitle: (ratingKey: string) => Promise<PlayTitle | null> = (k) => this.d.title?.(k) ?? Promise.resolve(null);
  private searchWaits: Partial<typeof SEARCH_WAITS> | null = null;
  /**
   * What is on this box now, by Plex's sessions read once: this item or another, playing (or loading) or paused (a
   * paused player is on the screen too, and a key into it acts on it). Plex not answering: nothing.
   */
  private async boxNow(id: string, item: PlayItem): Promise<BoxNow> {
    await this.freshLook();
    const list = await Promise.race([this.plexSessions().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 3000).unref?.())]);
    const fromBox = (list ?? []).filter((x) => x && (!x.state || x.state === 'playing' || x.state === 'buffering' || x.state === 'paused') && this.boxForPlayer({ product: x.product, address: x.address })?.id === id);
    const x = fromBox.find((y) => y.ratingKey === item.ratingKey) ?? fromBox[0];
    return x ? { item: x.ratingKey === item.ratingKey ? 'this' : 'other', state: x.state === 'paused' ? 'paused' : 'playing' } : null;
  }
  private async watchPlay(id: string, item: PlayItem, trace: (line: string) => void, gone: () => boolean, limitMs = this.limits.watchMs): Promise<'this' | 'other' | 'none'> {
    trace(`watching Plex's sessions for ${Math.round(limitMs / 1000)} s at most`);
    await this.freshLook();
    const start = Date.now();
    // Only a session that plays (or buffers): a paused one may be left from before.
    const plays = (x: PlexSession) => !x.state || x.state === 'playing' || x.state === 'buffering';
    while (Date.now() - start < limitMs && !gone()) {
      const list = await Promise.race([this.plexSessions().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 3000).unref?.())]);
      const fromBox = (list ?? []).filter((x) => x && plays(x) && this.boxForPlayer({ product: x.product, address: x.address })?.id === id);
      if (fromBox.some((x) => x.ratingKey === item.ratingKey)) {
        trace(`Plex's sessions: this item playing on this box after ${Math.round((Date.now() - start) / 1000)} s`);
        this.notePlaying(id);
        return 'this';
      }
      // The first real try started another film on the box: said by the keys' lengths only, and nothing is sent.
      const other = fromBox[0];
      if (other) {
        trace(`Plex's sessions: another item playing on this box (keys differ: its key ${other.ratingKey.length} digits, the one sent ${item.ratingKey.length})`);
        this.notePlaying(id);
        return 'other';
      }
      await new Promise((r) => setTimeout(r, this.limits.watchEveryMs).unref?.());
    }
    trace(`Plex's sessions: nothing playing on this box within ${Math.round(limitMs / 1000)} s`);
    return 'none';
  }
  /**
   * The owner's choice of the profile to switch to before Plex is opened (slice 3), by the handle the page has, or
   * null for "none: do not change". Saved at once. Only a profile the box listed at its last asking can be chosen.
   */
  setProfile(id: string, key: string | null): { ok: boolean; error?: 'not_paired' | 'not_listed' | 'store_failed' } {
    if (!this.records().some((r) => r.id === id) || !this.keys()[id]) return { ok: false, error: 'not_paired' };
    const list = (this.d.state.get<Record<string, { list?: { id: string }[] }>>('appletv.accounts') ?? {})[id]?.list ?? [];
    const account = key === null ? null : list.find((a) => this.accountKey(id, a.id) === key);
    if (key !== null && !account) return { ok: false, error: 'not_listed' };
    try {
      const all = { ...(this.d.state.get<Record<string, string>>('appletv.profile') ?? {}) };
      if (account) all[id] = account.id;
      else delete all[id];
      this.d.state.set('appletv.profile', all);
      // Choosing again, a profile or "none", answers the "let go" mark.
      const lost = { ...(this.d.state.get<Record<string, number>>('appletv.profileLost') ?? {}) };
      if (id in lost) {
        delete lost[id];
        this.d.state.set('appletv.profileLost', lost);
      }
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    this.log(`a profile for Plex: ${account ? 'chosen' : 'none'}`);
    return { ok: true };
  }
  private startJob(id: string, what: AskJob['what'], item?: PlayItem): { ok: boolean; error?: 'not_paired' | 'busy' | 'store_failed' } {
    if (!this.records().some((r) => r.id === id) || !this.keys()[id]) return { ok: false, error: 'not_paired' };
    if (this.asks.has(id) || this.attempt || this.checking.has(id)) return { ok: false, error: 'busy' };
    // The box has one connection at most: the remote's goes first (the next key opens it again).
    this.closeRemote(id, 'an order or an asking began', true);
    this.endRead(id, 'an order or an asking began');
    const now = this.now();
    // Play: the box's part as Open Plex's, and then the watch of Plex's sessions.
    // An order that wakes or plays walks the path to the screen first: its time is added.
    const walk = (what === 'wake' || what === 'plex' || what === 'play') && this.pathSet(id) ? this.limits.pathMs : 0;
    const job: AskJob = { what, since: now, until: now + walk + (what === 'play' && this.d.beforePlay ? 45_000 : 0) + (what === 'plex' ? this.limits.plexWholeMs : what === 'play' ? this.limits.plexWholeMs + (this.playBy === 'search' ? this.limits.searchMs : 0) + this.limits.watchMs : this.limits.askWholeMs), ...(item ? { item } : {}) };
    try {
      this.d.state.set('appletv.job', { ...(this.d.state.get<Record<string, AskJob>>('appletv.job') ?? {}), [id]: job });
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    const running: RunningAsk = { ...job, link: null, off: false };
    this.asks.set(id, running);
    if (what === 'ask') this.askEnds.delete(id);
    this.log(what === 'ask' ? 'asking a box: started' : `an order (${what}): started`);
    this.runAsk(id, running).catch(() => {});
    return { ok: true };
  }

  /** The end of an order: its trace under its box, the last order for State now, and the log. Nothing else is kept. */
  private endOrder(id: string, job: RunningAsk, turn: number, cut: boolean, end: string, acted: Acted | null, kind: { says?: string }, steps: string[], trace: (line: string) => void): void {
    if (cut) trace('Core was stopping: the connection was closed and nothing more was sent');
    else if (end === 'forgotten') trace('the box was forgotten or paired anew meanwhile: nothing more was sent');
    const sentCode: OrderEnd | undefined = acted && end === 'answered' ? ({ answered: 'done', refused: 'order_refused', no_answer: 'order_unanswered', not_listed: 'plex_not_listed', not_confirmed: 'plex_unconfirmed', not_taken_after_switch: 'plex_after_switch' } as const)[acted.sent] : undefined;
    // Play that went through: playing (seen in Plex's sessions), sent but not seen, or Plex opened plain.
    // Play that went through (L4): this item playing, another item started, or Plex open for the remote.
    // Play by Search (atv-search-1): how far it went, and what Plex's sessions then showed on this box.
    const searchCode = (): OrderEnd | null => {
      const sr = acted?.search;
      if (!sr) return null;
      if (sr.end === 'no_title' || sr.end === 'search_not_open' || sr.end === 'not_typed' || sr.end === 'show_open' || sr.end === 'box_playing' || sr.end === 'box_paused_same' || sr.end === 'not_stopped' || sr.end === 'plex_not_reopened') return sr.end;
      if (sr.end === 'connection_lost') return 'order_unanswered';
      return acted?.seen === 'this' ? 'playing' : acted?.seen === 'other' ? (sr.stopped ? 'other_item_stopped' : 'other_item') : 'search_none';
    };
    const playCode = (c: OrderEnd): OrderEnd => (job.what !== 'play' || c !== 'done' ? c : (searchCode() ?? (acted?.seen === 'this' ? 'playing' : acted?.seen === 'other' ? 'other_item' : 'plex_open_choose')));
    const code: OrderEnd = cut ? 'cut' : sentCode ? playCode(sentCode) : (end as OrderEnd);
    const word = orderWord(job.what as OrderKind, code, acted?.after ?? null);
    if (this.asks.get(id) === job) this.asks.delete(id);
    try {
      const jobs = { ...(this.d.state.get<Record<string, AskJob>>('appletv.job') ?? {}) };
      delete jobs[id];
      this.d.state.set('appletv.job', jobs);
      if (this.records().some((r) => r.id === id) && (this.turns.get(id) ?? 0) === turn) {
        const record: ActTrace = { at: job.since, endedAt: this.now(), what: job.what as OrderKind, code, end: word, ...(acted && code !== 'cut' ? { after: acted.after } : {}), ...(acted?.profile && code !== 'cut' ? { profile: acted.profile } : {}), ...(acted?.wokeFirst && code !== 'cut' ? { wokeFirst: true } : {}), ...(acted?.search ? { reached: acted.search.reached } : {}), ...kind, steps: steps.slice(-KEPT_STEPS) };
        this.d.state.set('appletv.acts', { ...(this.d.state.get<Record<string, ActTrace>>('appletv.acts') ?? {}), [id]: record });
        this.keepByKind(id, record);
        // Every play keeps its own trace, the last five per box: one report shows each try, not only the last.
        if (record.what === 'play') {
          const plays = { ...(this.d.state.get<Record<string, ActTrace[]>>('appletv.plays') ?? {}) };
          plays[id] = [...(Array.isArray(plays[id]) ? plays[id] : []), record].slice(-5);
          this.d.state.set('appletv.plays', plays);
        }
        // Every order ends with the power it last read (P2). Plex opened (or the box took the request after a
        // switch) means awake whatever the last question got: an app on the screen is a box that is on.
        if (acted && code !== 'cut') this.setPower(id, ['done', 'plex_after_switch', 'playing', 'sent_not_seen', 'plex_open_choose', 'other_item', 'other_item_stopped', 'search_not_open', 'not_typed', 'search_none', 'show_open', 'box_playing', 'box_paused_same', 'not_stopped', 'plex_not_reopened'].includes(code) && (job.what === 'plex' || job.what === 'play') ? 'awake' : acted.after, 'order');
      }
      this.d.state.set('appletv.lastAct', { at: job.since, what: job.what, end: word });
    } catch {
      /* the log below still says it */
    }
    this.log(`an order (${job.what}): ${word}`);
  }

  private async runAsk(id: string, job: RunningAsk): Promise<void> {
    const steps: string[] = [];
    const trace = (line: string) => void (steps.length < 200 && steps.push(line));
    // Item 1: a film sent straight to the box by AirPlay is stopped before Plex is opened for the new title.
    if (job.what === 'play' && this.d.endOther) {
      const said = await Promise.race([this.d.endOther(id).catch(() => 'the play straight on the box could not be stopped first: going on'), new Promise<string>((r) => setTimeout(() => r('stopping the play straight on the box took too long: going on'), this.limits.otherMs).unref?.())]);
      if (said) trace(said);
    }
    // The title's subtitle choice pointing at a file that is gone fails Plex's play on the box (6 Dec 2026): mended
    // first, behind this saved order (the request answered at once), 45 s at most whatever happens inside.
    if (job.what === 'play' && job.item && this.d.beforePlay) {
      const said = await Promise.race([this.d.beforePlay(job.item.ratingKey).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 45_000).unref?.())]);
      if (said) trace(said);
    }
    // Wake, Open Plex and Play: the path to the screen first (screen-path-1), before the box is reached and before the
    // order's own time starts; a walk that fails is said and the order goes on.
    if ((job.what === 'wake' || job.what === 'plex' || job.what === 'play') && this.pathSet(id)) {
      const walked = await Promise.race([this.walkPath(id).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), this.limits.pathMs).unref?.())]);
      trace(walked ? 'the path to the screen was walked' : 'the path to the screen could not be walked: going on');
    }
    const turn = this.turns.get(id) ?? 0;
    // Read again after every wait (rule 3): a box forgotten or paired anew meanwhile is asked nothing more.
    const gone = () => job.off || (this.turns.get(id) ?? 0) !== turn || !this.keys()[id];
    let end: 'answered' | 'forgotten' | AskFail = 'nothing_answered';
    let said: Asked | null = null;
    let acted: Acted | null = null;
    let kind: { says?: string } = {};
    // The whole asking has one limit of its own: at its end the connection is closed, whatever is waited for.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      trace('the time of the whole asking was over: the connection was closed');
      job.link?.close();
    }, job.what === 'play' && this.playBy === 'search' ? Math.max(1, job.until - job.since) : job.what === 'plex' || job.what === 'play' ? this.limits.plexWholeMs : this.limits.askWholeMs);
    try {
      await this.freshLook();
      // A remote of this box that was just closed has its connection gone first: one connection per box.
      await this.remoteGone(id);
      const box = this.boxOf(id);
      const credentials = this.keys()[id];
      kind = this.saysOf(box?.models[0] ?? this.records().find((r) => r.id === id)?.model ?? null, box?.os ?? null);
      if (gone() || !credentials) end = 'forgotten';
      else if (!box || !box.port || !box.addresses.length) {
        trace(box ? 'the box did not say where its Companion link is' : 'the box did not answer the look');
        end = box ? 'box_no_answer' : 'not_found';
      } else if (!(job.link = await this.open(box))) {
        trace('could not connect to the box');
        end = 'box_no_answer';
      } else if (gone()) end = 'forgotten';
      else if (timedOut || this.now() >= job.until) end = 'took_too_long';
      else {
        trace('connected');
        try {
          const keys = await pairVerify(job.link, credentials, Math.min(this.limits.stepMs, Math.max(1, job.until - this.now())), trace);
          if (gone()) end = 'forgotten';
          else {
            // Who asks: two made-up identifiers of ours for this box, made from its key so that they stay the same; never printed.
            const who = whoOf(credentials);
            if (job.what === 'ask') {
              said = await askBox(job.link, keys, who, { stepMs: this.limits.askStepMs, until: job.until }, trace, () => this.now());
              // Refused is not silent: a box that said no to every question is said as that, and the card asks for a report.
              end = gone() ? 'forgotten' : said.answered ? 'answered' : said.refused >= 3 ? 'questions_refused' : 'nothing_answered';
            } else {
              // The id to open is read again here, after every wait: the one the box listed at its last asking.
              const plexId = (this.d.state.get<Record<string, AskedRecord>>('appletv.asked') ?? {})[id]?.plexId;
              const profile = (this.d.state.get<Record<string, string>>('appletv.profile') ?? {})[id];
              const order: Order | null =
                job.what === 'plex'
                  ? plexId
                    ? { what: 'plex', plexId, ...(profile ? { profile } : {}) }
                    : null
                  : job.what === 'play'
                    ? plexId && job.item
                      ? { what: 'play', plexId, ...(profile ? { profile } : {}), link: linkForm(job.item, this.linkOrder(id)[0]), warm: this.now() - (this.plexOpenedAt.get(id) ?? -Infinity) < 10 * 60_000 }
                      : null
                    : { what: job.what as 'wake' | 'sleep' };
              // The kind of the title and the link forms by number: never the title, its key or the server's id.
              if (order?.what === 'play') {
                trace(`play: ${job.item!.kind === 'movie' ? 'a film' : 'an episode'}; link form ${order.link.form}`);
                // Is what the link carries this server's own (the first real tries opened another film, then Plex's
                // home)? Yes or no, and lengths only: never the key or the id.
                const c = job.item!.checks;
                if (c) trace(`the key sent is an item of this Plex server: ${c.keyHere ? 'yes' : 'no'} (${c.keyLength} digits) · the server id sent is this server's: ${c.serverHere ? 'yes' : 'no'} (${c.serverLength} letters)`);
              }
              // Play by Search: the title as Plex knows it, asked now (10 s at most); never traced. One Plex does not
              // name is not searched for.
              let noTitle = false;
              if (order?.what === 'play' && this.playBy === 'search') {
                const item = job.item!;
                const named = await Promise.race([this.itemTitle(item.ratingKey).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 10_000).unref?.())]);
                const text = item.kind === 'episode' ? named?.show : named?.title;
                if (!named || !text || gone()) noTitle = true;
                else {
                  trace(`play by Plex's search: ${item.kind === 'movie' ? 'a film' : "an episode (its show's page)"}; Plex keeps a position: ${named.resume ? 'yes' : 'no'}; from the start: ${item.fromStart ? 'yes' : 'no'}`);
                  const off = () => job.off || !!job.stopping || (this.turns.get(id) ?? 0) !== turn || !this.keys()[id];
                  order.search = {
                    text,
                    episode: item.kind === 'episode',
                    resume: named.resume,
                    fromStart: !!item.fromStart,
                    watch: (ms) => this.watchPlay(id, item, trace, off, ms),
                    busy: () => this.boxNow(id, item),
                    ...(item.takeOver ? { takeOver: item.takeOver } : {}),
                    live: () => !off(),
                  };
                }
              }
              if (noTitle) {
                trace('Plex did not say the title: nothing was opened');
                acted = { what: 'play', sent: 'answered', before: 'unknown', after: 'unknown', search: { end: 'no_title', reached: [] } };
                end = 'answered';
              } else if (!order) {
                trace('no bundle id of Plex is kept (the box was asked again meanwhile, or forgotten): nothing was opened');
                acted = { what: job.what === 'play' ? 'play' : 'plex', sent: 'not_listed', before: 'unknown', after: 'unknown' };
                end = 'answered';
              } else {
                acted = await actBox(job.link, keys, who, order, { stepMs: this.limits.askStepMs, until: job.until, pollMs: this.limits.pollMs, polls: 5, launchGapMs: this.limits.launchGapMs, playSettleColdMs: this.limits.playSettleColdMs, playSettleWarmMs: this.limits.playSettleWarmMs, ...(this.searchWaits ? { searchWaits: this.searchWaits } : {}) }, trace, () => this.now());
                end = gone() ? 'forgotten' : 'answered';
              }
            }
          }
        } catch (err) {
          const code = err instanceof PairError ? err.code : 'garbage';
          end = gone() ? 'forgotten' : code === 'refused' || code === 'not_this_box' ? 'refused' : timedOut ? 'took_too_long' : code === 'box_no_answer' || code === 'closed' ? 'box_no_answer' : 'garbage';
        }
      }
    } catch {
      end = 'garbage';
    } finally {
      clearTimeout(timer);
      if (job.link) {
        job.link.takeNotes().forEach(trace);
        job.link.close();
        trace('closed');
      }
    }
    const cut = !!job.stopping;
    // Play: what the box learnt of the link forms, and whether the title is then seen playing (the connection is
    // closed: only Plex is asked). Plex opened plain is not watched: the owner chooses the title himself.
    // Plex opened by an order (plain): the next Play within ten minutes finds it warm and settles less.
    if ((job.what === 'plex' || job.what === 'play') && acted?.sent === 'answered' && !cut) this.plexOpenedAt.set(id, this.now());
    if (job.what === 'play' && acted && !cut && end === 'answered' && acted.sent === 'answered' && acted.link !== undefined && job.item) {
      if (typeof acted.link === 'string') acted.seen = await this.watchPlay(id, job.item, trace, () => job.off || !!job.stopping || (this.turns.get(id) ?? 0) !== turn);
      const form = typeof acted.link === 'string' ? acted.link : this.linkOrder(id)[0];
      this.keepLinkForm(id, form, acted.seen === 'this');
    }
    if (job.what !== 'ask') return this.endOrder(id, job, turn, !!job.stopping, end, acted, kind, steps, trace);
    if (cut) trace('Core was stopping: the connection was closed and nothing more was asked');
    else if (end === 'forgotten') trace('the box was forgotten or paired anew meanwhile: nothing more was asked');
    // The job is over whatever happened.
    if (this.asks.get(id) === job) this.asks.delete(id);
    try {
      const jobs = { ...(this.d.state.get<Record<string, AskJob>>('appletv.job') ?? {}) };
      delete jobs[id];
      this.d.state.set('appletv.job', jobs);
      const word = cut ? 'cut by a restart' : (END_WORDS[end] ?? end);
      // The trace under its box (only while the box is paired: a forgotten box leaves none), and the last end for State now.
      if (this.records().some((r) => r.id === id) && (this.turns.get(id) ?? 0) === turn)
        this.d.state.set('appletv.asks', { ...(this.d.state.get<Record<string, AskTrace>>('appletv.asks') ?? {}), [id]: { at: job.since, end: word, ...kind, steps: steps.slice(-KEPT_STEPS) } });
      this.d.state.set('appletv.lastAsk', { at: job.since, end: word });
      // Kept only for the pairing that was asked, and only what the box really said: an asking in which it answered
      // nothing changes nothing, and one in which it did not say which apps it has keeps what it said before.
      if (!cut && said?.answered && end === 'answered' && this.records().some((r) => r.id === id)) {
        const all = this.d.state.get<Record<string, AskedRecord>>('appletv.asked') ?? {};
        const before = all[id];
        const now = this.now();
        const apps = said.plex !== 'unknown' ? { apps: said.apps, plex: said.plex, ...(said.plexId ? { plexId: said.plexId } : {}), appsAt: now } : before ? { apps: before.apps, plex: before.plex, ...(before.plexId ? { plexId: before.plexId } : {}), ...(before.plex !== 'unknown' ? { appsAt: before.appsAt ?? before.at } : {}) } : { apps: null, plex: 'unknown' as const };
        const kept: AskedRecord = { at: now, power: said.power, powerAtEnd: said.powerAtEnd, ...apps };
        this.d.state.set('appletv.asked', { ...all, [id]: kept });
        // The power the asking last read (the end's before the start's): only a state the box said.
        const p = said.powerAtEnd !== 'unknown' ? said.powerAtEnd : said.power;
        if (p !== 'unknown') this.setPower(id, p, 'asking');
        // The profiles as the box said them (a box that did not say them keeps the earlier list). A profile chosen
        // for Plex that the box no longer lists is let go: the owner chooses again.
        if (said.accounts) {
          this.d.state.set('appletv.accounts', { ...(this.d.state.get<Record<string, unknown>>('appletv.accounts') ?? {}), [id]: { at: now, list: said.accounts } });
          const chosen = this.d.state.get<Record<string, string>>('appletv.profile') ?? {};
          if (chosen[id] && !said.accounts.some((a) => a.id === chosen[id])) {
            const rest = { ...chosen };
            delete rest[id];
            this.d.state.set('appletv.profile', rest);
            // Kept with its time, so the card can say so until the owner chooses again.
            this.d.state.set('appletv.profileLost', { ...(this.d.state.get<Record<string, number>>('appletv.profileLost') ?? {}), [id]: now });
          }
        }
      }
    } catch {
      /* the page still sees the end below */
    }
    if (!cut && end !== 'answered' && end !== 'forgotten') this.askEnds.set(id, { at: this.now(), error: end });
    this.log(`asking a box: ${cut ? 'cut by a restart' : (END_WORDS[end] ?? end)}`);
  }

  private async checkOnce(id: string, turn: number): Promise<CheckResult | 'not_paired'> {
    const before = this.records().find((r) => r.id === id);
    if (!before || !this.keys()[id]) return 'not_paired';
    const steps: string[] = [];
    let said = await this.verifyNow(id, steps);
    if (said.result === 'refused' || said.result === 'not_this_box') {
      await this.pause(this.limits.recheckMs);
      // Read again after the minute. Forgotten or paired anew meanwhile: nothing more is asked of the box.
      if ((this.turns.get(id) ?? 0) !== turn) return said.result;
      // A pairing began meanwhile: a box with a code on its TV has the network to itself. Said once is not believed,
      // so nothing is written to the record; the trace says why the check ended here.
      if (this.attempt) {
        steps.push('refused once; not asked again because a pairing began');
        try {
          this.d.state.set('appletv.lastCheck', { at: this.now(), result: 'unclear', steps: steps.slice(-KEPT_STEPS) });
        } catch {
          /* only the trace */
        }
        return 'unclear';
      }
      steps.push('asked once more');
      const again = await this.verifyNow(id, steps);
      // Believed only when said twice; anything else the second time is what stands.
      if (again.result !== 'not_paired') said = again;
    }
    const result = said.result;
    if (result === 'not_paired') return result;
    // Read again: the box may have been paired anew or forgotten while this ran. Only the same pairing is written to.
    const records = this.records();
    const rec = records.find((r) => r.id === id);
    if (!rec || rec.pairedAt !== before.pairedAt || (this.turns.get(id) ?? 0) !== turn) return result;
    const now = this.now();
    rec.check = { at: now, result, ...(result === 'good' ? { goodAt: now } : rec.check?.goodAt ? { goodAt: rec.check.goodAt } : {}) };
    if (result === 'good' && said.box) {
      // Proven to be the paired box: what it says of itself now is learnt. Its identifiers are added; its host name
      // takes the place of the old one (a renamed box leaves its old name free for another box).
      rec.marks = [...new Set([...rec.marks, ...said.box.marks])].slice(0, 8);
      rec.host = said.box.hostMark ?? rec.host ?? null;
    }
    this.d.state.set('appletvs', records);
    try {
      this.d.state.set('appletv.lastCheck', { at: now, result, steps: steps.slice(-KEPT_STEPS) });
    } catch {
      /* said in the record already */
    }
    this.log(`check: ${result}`);
    return result;
  }

  private async verifyNow(id: string, steps: string[]): Promise<{ result: CheckResult | 'not_paired'; box?: FoundAppleTv }> {
    const trace = (line: string) => void (steps.length < 200 && steps.push(line));
    const credentials = this.keys()[id];
    if (!credentials) return { result: 'not_paired' };
    await this.freshLook();
    await this.remoteGone(id);
    const box = this.boxOf(id);
    if (!box || !box.port || !box.addresses.length) {
      trace(box ? 'the box did not say where its Companion link is' : 'the box did not answer the look');
      return { result: 'no_answer' };
    }
    const link = await this.open(box);
    if (!link) {
      trace('could not connect to the box');
      return { result: 'no_answer' };
    }
    try {
      await pairVerify(link, credentials, this.limits.stepMs, trace);
      return { result: 'good', box };
    } catch (err) {
      const code = err instanceof PairError ? err.code : 'garbage';
      return { result: code === 'refused' || code === 'not_this_box' ? code : code === 'box_no_answer' || code === 'closed' ? 'no_answer' : 'unclear' };
    } finally {
      link.takeNotes().forEach(trace);
      link.close();
    }
  }

  /** Core is stopping: the connection of a try in progress is closed (the code on the TV goes away by itself). */
  stop(): void {
    for (const id of [...this.remotes.keys()]) this.closeRemote(id, 'Core was stopping', true);
    if (this.reading) this.endRead(this.reading.id, 'Core was stopping');
    // An asking going on ends here, as cut by the restart that this stop is part of; its connection is closed.
    for (const job of this.asks.values()) {
      job.off = true;
      job.stopping = true;
      job.link?.close();
    }
    const t = this.attempt;
    if (!t) return;
    this.attempt = null;
    if (t.timer) clearTimeout(t.timer);
    if (t.link) {
      t.link.onEnd = null;
      t.link.close();
    }
  }
}

/**
 * The form of an address, never the address itself (the report's line on a Plex player): which kind of network
 * address it is, so a report can tell why a player was or was not matched to a box.
 */
export function addressForm(a: string | undefined): string {
  if (!a) return 'none';
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) ? 'IPv4 private' : 'IPv4 other';
  }
  if (a.includes(':')) return /^fe[89ab]/i.test(a) ? 'IPv6 link-local' : 'IPv6';
  return 'a name';
}
/** Who asks: two made-up identifiers of ours for this box, made from its key so that they stay the same; never printed. */
function whoOf(credentials: AppleTvCredentials): { id: string; pubId: string; clientId: string } {
  const made = crypto.createHash('sha256').update(`asker:${credentials.seed}`).digest();
  return { id: made.subarray(0, 6).toString('hex'), pubId: [...made.subarray(6, 12)].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':'), clientId: credentials.clientId };
}
/** How an asking ended, as State now and the report say it. */
const END_WORDS: Record<string, string> = { answered: 'answered', nothing_answered: 'nothing answered', questions_refused: 'refused', refused: 'the keys were refused', forgotten: 'the box was forgotten meanwhile' };
/** The stores that hold something of one box beside its record: removed with its pairing (Forget, or a new pairing). */
const BOX_STORES = ['appletv.asked', 'appletv.asks', 'appletv.acts', 'appletv.ordersByKind', 'appletv.accounts', 'appletv.profile', 'appletv.profileLost', 'appletv.remote', 'appletv.power', 'appletv.powerReads', 'appletv.linkForms', 'appletv.plays'];
/** The orders as the report names them. */
const ORDER_NAMES: Record<string, string> = { wake: 'Wake', sleep: 'Put to sleep', plex: 'Open Plex', play: 'Play a title' };
/** How an order ended, in the report's and State now's words (plain letters only: the report prints nothing else). */
function orderWord(what: OrderKind, code: OrderEnd, after: Power | null): string {
  if (code === 'done') return what === 'plex' ? 'sent' : after === 'awake' ? 'sent and the box says it is awake' : after === 'asleep' ? 'sent and the box says it is asleep' : 'sent and the box did not say more';
  return ({ playing: 'playing on the box', other_item_stopped: 'another item started and was stopped', search_not_open: 'the search field of plex did not open', not_typed: 'no letter of the title could be typed', search_none: 'sent by search and not seen playing', show_open: 'the page of the show was opened', no_title: 'plex did not say the title', box_playing: 'something was already playing on the box', box_paused_same: 'this title was paused on the box', not_stopped: 'what was on the box did not stop', plex_not_reopened: 'plex was not opened again at its home', sent_not_seen: 'sent and not seen playing', plex_open_choose: 'plex open and nothing playing', other_item: 'another item started', order_refused: 'the box refused it', order_unanswered: 'no answer to it', plex_not_listed: 'plex is not listed now', plex_after_switch: 'the profile was switched and the second request to open plex was not taken', plex_unconfirmed: 'the list of apps did not come', cut: 'cut by a restart', refused: 'the keys were refused', forgotten: 'the box was forgotten meanwhile' } as Record<string, string>)[code] ?? code;
}
/** The newest power state a box said: at an asking, or after an order. */
function lastPower(asked: AskedRecord | undefined, act: ActTrace | undefined): { at: number; state: 'awake' | 'asleep' } | null {
  const said: { at: number; state: 'awake' | 'asleep' }[] = [];
  if (asked && typeof asked.at === 'number') {
    const p = asked.powerAtEnd !== 'unknown' ? asked.powerAtEnd : asked.power;
    if (p !== 'unknown') said.push({ at: asked.at, state: p });
  }
  if (act && typeof act.endedAt === 'number' && (act.after === 'awake' || act.after === 'asleep')) said.unshift({ at: act.endedAt, state: act.after });
  // On the same tick of the clock the order's word is the newer one: it came after the asking it was given on.
  return said.sort((a, b) => b.at - a.at)[0] ?? null;
}
const TRY_WORDS: Record<TryState, string> = { asking: 'asking the box for a code', code: 'waiting for the code to be typed', verifying: 'checking the code' };
const day = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const CHECK_WORDS: Record<CheckResult, string> = {
  good: 'good',
  refused: 'the box no longer accepts the keys (pair again)',
  not_this_box: 'the answer was not signed by the box that was paired (pair again)',
  no_answer: 'not reachable then',
  unclear: 'not clear (the answer could not be read)',
};
/** A record in the report's fixed words. */
export function recordWords(rec: AppleTvRecord, hasKeys: boolean): string {
  const check = rec.check ? `last check: ${CHECK_WORDS[rec.check.result] ?? 'not known'}, ${day(rec.check.at)} UTC${rec.check.result !== 'good' && rec.check.goodAt ? ` (last good: ${day(rec.check.goodAt)} UTC)` : ''}` : 'last check: none yet';
  return `paired here: ${hasKeys ? 'yes' : 'the record is here but its keys are not'}, since ${day(rec.pairedAt)} UTC · ${check}`;
}

/** The one pairing machine of this Core; set when the server is built. */
export const appleTvPairing: { instance: AppleTvPairing | null } = { instance: null };
