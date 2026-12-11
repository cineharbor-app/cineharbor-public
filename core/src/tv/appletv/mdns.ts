/**
 * Finds the Apple TVs on the home network by Bonjour (multicast DNS): one question every device on a network
 * answers. No pairing, nothing shown on any screen, nothing kept: the look is made when a report is built and
 * its answer lives only until the report is written.
 *
 * WHAT IS KNOWN, AND FROM WHERE. Nothing here was tried on a real Apple TV. The service names and the field
 * names come from the open project pyatv (its protocol pages and its code):
 *   - `_companion-link._tcp`: `rpMd` is the model ("AppleTV14,1"); `rpFl` is a number of flags, where 0x04 means
 *     pairing is switched off and 0x4000 means pairing with a code is possible.
 *   - `_airplay._tcp`: `model` is the model again; `osvers` is the tvOS version.
 * WHAT ONLY THE OWNER'S REPORT WILL SHOW: whether a question from Core's own port is answered on his Mac and
 * network; whether a sleeping box is still announced; whether today's tvOS still sends `osvers`; how the fields
 * are really spelled (the report prints the names of the fields it saw, for exactly this).
 * So the reader is forgiving: a field it does not know is passed over, a missing one is "not said", a packet
 * that is cut or is no DNS at all gives what could be read, and nothing here throws.
 *
 * PRIVACY. These answers also carry hardware addresses, pairing identifiers and public keys. Only four fields
 * are ever read out of an answer (the two models, the version, the flags), each kept only if it has the shape
 * it should have. Everything else is dropped where it is read, before anything is put together. The addresses
 * of a box are kept in memory for one use inside Core (which Plex player is at that box) and are never printed.
 */
import dgram from 'node:dgram';
import os from 'node:os';

const PTR = 12;
const TXT = 16;
const SRV = 33;
const A = 1;
const AAAA = 28;
/**
 * The services asked about: the Apple TV's two, and Google Cast's (devices-1: the list of devices at home). (`_raop._tcp`
 * is left alone on purpose: its names begin with a hardware address.)
 */
const SERVICES = ['_companion-link', '_airplay', '_googlecast'] as const;
type Service = (typeof SERVICES)[number];

// --- reading an answer ------------------------------------------------------------------------------------------
export interface DnsRecord {
  type: number;
  name: string[];
  /** PTR and SRV: the name the record points at. */
  target?: string[];
  /** A and AAAA: the address, written the usual way. */
  address?: string;
  /** TXT: its bytes, not yet read. */
  data?: Buffer;
  /** SRV: the port the service listens on. */
  port?: number;
}

/**
 * A name of a packet, from `at`: its labels and where the reading goes on. A pointer may only point backwards, and
 * at most 16 are followed (an honest name follows one or two): a packet made of a long chain of pointers would
 * otherwise cost thousands of steps for every name in it.
 */
function readName(buf: Buffer, at: number): { labels: string[]; next: number } {
  const labels: string[] = [];
  let pos = at;
  let next = -1;
  let length = 0;
  let hops = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('cut');
    const n = buf[pos];
    if (n === 0) return { labels, next: next < 0 ? pos + 1 : next };
    if ((n & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('cut');
      const to = ((n & 0x3f) << 8) | buf[pos + 1];
      if (to >= pos || ++hops > 16) throw new Error('pointer');
      if (next < 0) next = pos + 2;
      pos = to;
      continue;
    }
    if (n & 0xc0) throw new Error('label');
    if (pos + 1 + n > buf.length) throw new Error('cut');
    length += n + 1;
    if (length > 255) throw new Error('long');
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + n));
    pos += 1 + n;
  }
}

/** The records of one DNS answer. `whole` is false when the packet was cut or is no answer: the records before the trouble are still given. */
export function parseAnswer(buf: Buffer): { records: DnsRecord[]; whole: boolean } {
  const { records, whole } = parseAnswerCounted(buf);
  return { records, whole };
}
/** The same, with how many records were looked at (also the ones passed over): the measure of the work done. */
function parseAnswerCounted(buf: Buffer): { records: DnsRecord[]; whole: boolean; seen: number } {
  const records: DnsRecord[] = [];
  let seen = 0;
  try {
    if (buf.length < 12 || !(buf[2] & 0x80)) return { records, whole: false, seen: 1 };
    let pos = 12;
    // An answer carries no questions, or ours back (two; a follow-up's can be a few dozen). A packet with more
    // than 64 is no answer to us and is not read, and each question read counts as work like a record: thousands
    // of questions would otherwise be work outside every other bound.
    const questions = buf.readUInt16BE(4);
    if (questions > 64) throw new Error('questions');
    for (let q = questions; q > 0; q--) {
      seen++;
      pos = readName(buf, pos).next + 4;
    }
    const count = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
    // No real answer holds more than a few dozen records: a packet that says more is read up to 300.
    for (let i = 0; i < Math.min(count, 300); i++) {
      seen++;
      const name = readName(buf, pos);
      pos = name.next;
      if (pos + 10 > buf.length) throw new Error('cut');
      const type = buf.readUInt16BE(pos);
      const len = buf.readUInt16BE(pos + 8);
      const start = pos + 10;
      if (start + len > buf.length) throw new Error('cut');
      pos = start + len;
      const rec: DnsRecord = { type, name: name.labels };
      if (type === PTR) rec.target = readName(buf, start).labels;
      else if (type === SRV && len >= 7) (rec.target = readName(buf, start + 6).labels), (rec.port = buf.readUInt16BE(start + 4));
      else if (type === TXT) rec.data = buf.subarray(start, start + len);
      else if (type === A && len === 4) rec.address = [...buf.subarray(start, start + 4)].join('.');
      else if (type === AAAA && len === 16) rec.address = sameAddress(Array.from({ length: 8 }, (_, g) => buf.readUInt16BE(start + g * 2).toString(16)).join(':'));
      else continue;
      records.push(rec);
    }
    return { records, whole: count <= 300, seen: seen + 1 };
  } catch {
    return { records, whole: false, seen: seen + 1 };
  }
}

/** An address written one way, so two spellings of one address compare equal. Used inside Core only. */
export function sameAddress(text: string): string {
  const a = text.trim().toLowerCase().replace(/%.*$/, '');
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!a.includes(':')) return a;
  try {
    return new URL(`http://[${a}]/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return a;
  }
}

/** What is taken out of a box's fields: nothing else of them is kept anywhere. */
interface Fields {
  model: string | null;
  os: string | null;
  flags: number | null;
  /** A field named rpMd or model came (whatever its value). */
  modelNamed: boolean;
  /** The flag fields and the protocol version as the box wrote them (see `Raw`); a name that never came is absent. */
  raw: { rpfl?: Raw; flags?: Raw; features?: Raw; rpvr?: Raw };
  /** What tells this box from another, already made unreadable by `Marker` (never the value itself). */
  marks: string[];
  /**
   * For the list of devices at home: a model of any maker (`model` of AirPlay, `md` of Cast; Plex's fixed words only),
   * AirPlay's `manufacturer`, Cast's capability bits (`ca`) and the name Cast shows (`fn`, for the owner's screen only).
   */
  anyModel?: string;
  manufacturer?: string;
  castCaps?: number;
  castName?: string;
}
/**
 * Turns something that names one box (an identifier it announces, its host name) into a mark that names it only
 * to this Core: a hash with a secret of this Mac. Given by the pairing's store; without one no mark is made and
 * no identifier is looked at. The value itself is dropped where it is read, like every other field not on the list.
 */
export type Marker = (kind: string, value: string) => string;
/**
 * A value printed as the box said it: the text, cleaned to its one allowed shape, or `false` when it came in any
 * other shape (then it is never printed). Only four fields are taken this way, and why they may be:
 *   - `rpFl` (companion-link), `flags` and `features` (airplay) are numbers of capability bits. They are the same
 *     for every box of one model and one setting: they say what a box can do, not which box it is. Taken only as
 *     a hex number: `rpFl` of 8 digits at most; airplay's two of 16 at most, or two such parts with a comma (the
 *     form airplay uses).
 *   - `rpVr` (companion-link) is a protocol version ("715.2"): up to four numbers of four digits, and never four
 *     small ones, which would look like an address.
 * They are printed because the pairing word is read out of `rpFl` by a rule taken from open implementations, and
 * on the owner's boxes that word did not follow the setting: only the raw value can show which bit to read.
 */
export type Raw = string | false;
const hex = (part: string) => `0x${part.replace(/^0x/i, '').toLowerCase()}`;
function rawOf(k: string, value: string): Raw {
  if (k === 'rpfl') return /^(0x)?[0-9a-f]{1,8}$/i.test(value) ? hex(value) : false;
  if (k === 'rpvr') return /^\d{1,4}(\.\d{1,4}){0,3}$/.test(value) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(value) ? value : false;
  return /^(0x)?[0-9a-f]{1,16}(,(0x)?[0-9a-f]{1,16})?$/i.test(value) ? value.split(',').map(hex).join(',') : false;
}
/** The model as an Apple TV writes it, read forgivingly: any capitals, spaces or zero bytes around it. Anything else is no model. */
function modelOf(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  const m = value.replace(/^[ \u0000]+|[ \u0000]+$/g, '').match(/^appletv(\d{1,3},\d{1,2})$/i);
  return m ? `AppleTV${m[1]}` : null;
}

/**
 * The field names an Apple TV is known to send (from pyatv's pages and code). Only these are ever printed, spelled
 * as the box spelled them; any other name is only counted: a name could be made of anything, a hardware address too.
 */
const KNOWN_NAMES: Record<Service, Set<string>> = {
  '_companion-link': new Set(['rpmd', 'rpfl', 'rpvr', 'rpha', 'rphn', 'rpad', 'rphi', 'rpba', 'rpmac', 'rpmrtid']),
  '_airplay': new Set(['model', 'osvers', 'deviceid', 'features', 'ft', 'flags', 'pk', 'pi', 'psi', 'gid', 'gcgl', 'igl', 'acl', 'btaddr', 'srcvers', 'protovers', 'fex', 'vv', 'manufacturer', 'serialnumber', 'pw', 'rsf', 'fv', 'at']),
  // Google's Open Screen (cast/common/public/service_info.h) names id, ve, ca, st, fn, md; the others are seen in the wild.
  '_googlecast': new Set(['id', 've', 'ca', 'st', 'fn', 'md', 'cd', 'rm', 'ic', 'bs', 'nf', 'rs']),
};
interface Names {
  /** Known names, each once, as first spelled (by its small letters). */
  known: Map<string, string>;
  /** The others: kept only to be counted. */
  other: Set<string>;
}

/**
 * The fields of one TXT record: "name=value", each with its length before it. Only the four allowed values are
 * taken, each only in its proper shape. Of all the others only the NAME is noted (see KNOWN_NAMES).
 */
function readFields(data: Buffer, into: Fields, names: Names, known: Set<string>, mark: Marker | null = null): void {
  let pos = 0;
  while (pos < data.length) {
    const len = data[pos];
    const item = data.subarray(pos + 1, Math.min(pos + 1 + len, data.length));
    pos += 1 + len;
    const eq = item.indexOf(0x3d);
    const key = item.toString('latin1', 0, eq < 0 ? item.length : eq);
    if (known.has(key.toLowerCase())) {
      if (!names.known.has(key.toLowerCase())) names.known.set(key.toLowerCase(), key);
    }
    else if (key && names.other.size < 40) names.other.add(key);
    const k = key.toLowerCase();
    if (k === 'rpmd' || k === 'model') into.modelNamed = true;
    if (eq < 0) continue;
    const value = item.toString('latin1', eq + 1);
    // The first value of a name wins, as the DNS-SD rules say. A version is one to three small numbers ("26.1"): anything
    // longer could be an address, or the start of one, and is not taken.
    if ((k === 'rpfl' || k === 'rpvr' || k === 'flags' || k === 'features') && into.raw[k] === undefined) into.raw[k] = rawOf(k, value);
    // pyatv reads AirPlay's features from `ft` too, when `features` is not there.
    if (k === 'ft' && known.has('ft') && into.raw.features === undefined) into.raw.features = rawOf('features', value);
    // For the list of devices: a model and a maker of plain printable words (40 letters at most), Cast's bits as a
    // number, and the name Cast shows (cleaned and cut; shown to the owner only, never printed in a report).
    if ((k === 'model' || k === 'md' || k === 'rpmd') && into.anyModel === undefined && /^[\x20-\x7e]{1,40}$/.test(value)) into.anyModel = value.trim();
    if (k === 'manufacturer' && into.manufacturer === undefined && /^[\x20-\x7e]{1,40}$/.test(value)) into.manufacturer = value.trim();
    if (k === 'ca' && known.has('ca') && into.castCaps === undefined && /^\d{1,10}$/.test(value)) into.castCaps = Number(value);
    if (k === 'fn' && known.has('fn') && into.castName === undefined) into.castName = Buffer.from(value, 'latin1').toString('utf8').slice(0, 60);
    if (mark && k === 'id' && known.has('id') && /^[0-9A-Fa-f-]{16,64}$/.test(value) && into.marks.length < 6) into.marks.push(mark('cast', value.toLowerCase()));
    if ((k === 'rpmd' || k === 'model') && into.model === null && modelOf(value)) into.model = modelOf(value);
    else if (k === 'osvers' && into.os === null && /^\d{1,2}(\.\d{1,2}){0,2}$/.test(value)) into.os = value;
    // What stays the same for one box as long as it is not reset (airplay's three): only as a mark, and only when
    // it has the shape of an identifier (letters, digits, ":" and "-").
    else if (mark && (k === 'psi' || k === 'pi' || k === 'deviceid') && /^[0-9A-Za-z:-]{8,64}$/.test(value) && into.marks.length < 6) into.marks.push(mark(k, value.toLowerCase()));
    else if (k === 'rpfl' && into.flags === null && /^(0x)?[0-9a-f]{1,8}$/i.test(value)) into.flags = parseInt(value.replace(/^0x/i, ''), 16);
  }
}

interface Instance {
  service: Service;
  /** The name the device shows (the first label of its record's name). */
  shown: string;
  labels: string[];
  host: string | null;
  hostLabels: string[] | null;
  fields: Fields | null;
  names: Names;
  port: number | null;
}
interface Gathered {
  instances: Map<string, Instance>;
  hosts: Map<string, Set<string>>;
  unread: number;
}
const key = (labels: string[]) => labels.map((l) => l.toLowerCase()).join('\u0000');
/** Which of the two services a record's name belongs to ("<shown name>._airplay._tcp.local"), or null. */
function serviceOf(labels: string[]): Service | null {
  if (labels.length !== 4 || labels[2].toLowerCase() !== '_tcp' || labels[3].toLowerCase() !== 'local') return null;
  return SERVICES.find((s) => s === labels[1].toLowerCase()) ?? null;
}

/**
 * How much one reading of the answers may cost: this many records (and questions) over all the packets, and this
 * much time by the clock `now` (a test puts its own clock there). An
 * honest home sends a few dozen records. Past either bound the remaining packets are not read, and are counted as
 * such: answers made to cost the most must not hold up everything else Core does.
 */
export const WORK = { records: 6000, ms: 100, now: (): number => Date.now() };

/** Everything the answers say, put together by name. Bounded: by WORK, and a flood of answers fills 200 names and no more. */
function gather(packets: Buffer[], mark: Marker | null = null): Gathered {
  const g: Gathered = { instances: new Map(), hosts: new Map(), unread: 0 };
  const t0 = WORK.now();
  let read = 0;
  const instance = (labels: string[]): Instance | null => {
    const service = serviceOf(labels);
    if (!service) return null;
    const k = key(labels);
    let inst = g.instances.get(k);
    if (!inst && g.instances.size < 200) g.instances.set(k, (inst = { service, shown: labels[0], labels, host: null, hostLabels: null, fields: null, names: { known: new Map(), other: new Set() }, port: null }));
    return inst ?? null;
  };
  for (const packet of packets) {
    if (read >= WORK.records || WORK.now() - t0 >= WORK.ms) {
      g.unread++;
      continue;
    }
    const { records, whole, seen } = parseAnswerCounted(packet);
    read += seen;
    if (!whole) g.unread++;
    for (const r of records) {
      if (r.type === PTR && r.target) instance(r.target);
      else if (r.type === SRV && r.target) {
        const inst = instance(r.name);
        if (inst && !inst.host) (inst.host = key(r.target)), (inst.hostLabels = r.target), (inst.port = r.port ?? null);
      } else if (r.type === TXT && r.data) {
        const inst = instance(r.name);
        if (inst) readFields(r.data, (inst.fields ??= { model: null, os: null, flags: null, modelNamed: false, raw: {}, marks: [] }), inst.names, KNOWN_NAMES[inst.service], mark);
      } else if (r.address) {
        const k = key(r.name);
        let set = g.hosts.get(k);
        if (!set && g.hosts.size < 400) g.hosts.set(k, (set = new Set()));
        if (set && set.size < 8) set.add(r.address);
      }
    }
  }
  return g;
}

export interface FoundAppleTv {
  /** Its own name, as it announces it. */
  name: string;
  /** The model as the box says it; two when its two services disagree. */
  models: string[];
  /** The tvOS version, or null: not said. */
  os: string | null;
  pairing: 'possible' | 'off' | 'not offered' | 'not said';
  /**
   * The flag fields and the protocol version as the box wrote them: capability bits and a version, not identifiers
   * (see `Raw`). `undefined`: not said; `false`: said in an odd shape, never printed.
   */
  said: { rpFl?: Raw; rpVr?: Raw; airplayFlags?: Raw; airplayFeatures?: Raw };
  /** For matching a Plex player, and for connecting to the box, inside Core. NEVER printed, never stored. */
  addresses: string[];
  /** The port of its Companion link, for connecting inside Core. Never printed, never stored. */
  port: number | null;
  /** The port of its AirPlay service (video by AirPlay, step A), for connecting inside Core. Never printed, never stored. */
  airplayPort?: number | null;
  /**
   * Marks made of what the box itself says it is (airplay's identifiers), for this Core alone (see `Marker`); empty
   * when it said none, or no marker was given. They stay with a box whatever it is called.
   */
  marks: string[];
  /** The mark of its host name: the weakest, since a rename changes it and another box can take the name. Null without a marker or a host. */
  hostMark: string | null;
  /** One service that did not name its host and could not be joined for sure: it may be a box already listed. */
  maybe?: true;
}
export interface FieldNames {
  /** Names known to be an Apple TV's, each once, as first spelled. */
  known: string[];
  /** How many other names came: counted, never spelled. */
  other: number;
}
export interface Answers {
  boxes: FoundAppleTv[];
  /** Devices that answered and are not Apple TVs (a TV, a speaker, a Mac): only counted. */
  others: number;
  /** Packets that could not be read whole, or were not read at all (see WORK). */
  unread: number;
  /** The names of the fields the Apple TVs sent, per service: names only. */
  fields: { companion: FieldNames; airplay: FieldNames };
  /**
   * About the devices that are NOT judged Apple TVs, in counts and known names only: what the first report from a
   * home needs when a real box spells its model another way than the open implementations say.
   */
  strangers: { companion: number; airplay: number; oddModel: number; noModel: number; fields: { companion: FieldNames; airplay: FieldNames } };
}

/**
 * The Apple TVs among the answers. A device is an Apple TV when a model it says is "AppleTV<n>,<n>", nothing
 * else: TVs and speakers answer the same services. The two services of one box are joined by the host their
 * records name, never by the shown name alone.
 *
 * A service whose record naming its host never came is joined by its shown name, but only when that is sure: to
 * the one box of that name that lacks that service, or to the other host-less service of the same name, and only
 * when the two do not say they are different things (a speaker and an Apple TV of one name stay two; so do two
 * models). When a box of that name is there and already has that service, nobody can tell: the entry is `maybe`.
 */
export function readAnswers(packets: Buffer[], mark: Marker | null = null): Answers {
  const g = gather(packets, mark);
  const shownKey = (i: Instance) => i.shown.toLowerCase();
  /** What a service says it is: its model, "other" when its model field holds something else, null when it says nothing. */
  const says = (i: Instance) => i.fields?.model ?? (i.fields?.modelNamed ? 'other' : null);
  const agree = (list: Instance[], inst: Instance) => {
    const a = says(inst);
    const b = list.map(says).filter((x): x is string => x !== null);
    return a === null || b.length === 0 || b.includes(a);
  };
  const hosted = new Map<string, Instance[]>();
  const loose: { list: Instance[]; maybe: boolean }[] = [];
  for (const inst of g.instances.values()) if (inst.host) hosted.set(inst.host, [...(hosted.get(inst.host) ?? []), inst]);
  for (const inst of g.instances.values()) {
    if (inst.host) continue;
    const named = [...hosted.values()].filter((list) => list.some((i) => shownKey(i) === shownKey(inst)) && agree(list, inst));
    const free = named.filter((list) => !list.some((i) => i.service === inst.service));
    if (free.length === 1) {
      free[0].push(inst);
      continue;
    }
    const pair = loose.find((l) => shownKey(l.list[0]) === shownKey(inst) && !l.list.some((i) => i.service === inst.service) && agree(l.list, inst));
    if (pair) (pair.list.push(inst), (pair.maybe ||= named.length > 0));
    else loose.push({ list: [inst], maybe: named.length > 0 });
  }
  const boxes: FoundAppleTv[] = [];
  const empty = (): Record<Service, Names> => ({ '_companion-link': { known: new Map(), other: new Set() }, '_airplay': { known: new Map(), other: new Set() }, '_googlecast': { known: new Map(), other: new Set() } });
  const note = (into: Record<Service, Names>, list: Instance[]) => {
    for (const inst of list) {
      for (const [k, n] of inst.names.known) if (!into[inst.service].known.has(k)) into[inst.service].known.set(k, n);
      for (const n of inst.names.other) if (into[inst.service].other.size < 40) into[inst.service].other.add(n);
    }
  };
  const names = empty();
  const strange = empty();
  const strangers = { companion: 0, airplay: 0, oddModel: 0, noModel: 0 };
  let others = 0;
  for (const { host, list, maybe } of [...[...hosted].map(([host, list]) => ({ host, list, maybe: false })), ...loose.map((l) => ({ host: null, ...l }))]) {
    const companion = list.find((i) => i.service === '_companion-link');
    const airplay = list.find((i) => i.service === '_airplay');
    // A host that answered only Google Cast (asked for the list of devices at home) is nothing of the Apple TVs'.
    if (!companion && !airplay) continue;
    const models = [...new Set([companion?.fields?.model, airplay?.fields?.model].filter((m): m is string => !!m))];
    if (!models.length) {
      others++;
      if (companion) strangers.companion++;
      if (airplay) strangers.airplay++;
      if (list.some((i) => i.fields?.modelNamed)) strangers.oddModel++;
      else strangers.noModel++;
      note(strange, list);
      continue;
    }
    // Field names are noted here only from what is an Apple TV: another device's names say nothing about one.
    note(names, list);
    const flags = companion?.fields?.flags ?? null;
    boxes.push({
      name: (companion ?? airplay)!.shown,
      models,
      os: airplay?.fields?.os ?? companion?.fields?.os ?? null,
      pairing: flags === null ? 'not said' : flags & 0x04 ? 'off' : flags & 0x4000 ? 'possible' : 'not offered',
      said: { rpFl: companion?.fields?.raw.rpfl, rpVr: companion?.fields?.raw.rpvr, airplayFlags: airplay?.fields?.raw.flags, airplayFeatures: airplay?.fields?.raw.features },
      addresses: host ? [...(g.hosts.get(host) ?? [])] : [],
      port: companion?.port ?? null,
      airplayPort: airplay?.port ?? null,
      marks: mark ? [...new Set([...(airplay?.fields?.marks ?? []), ...(companion?.fields?.marks ?? [])])].slice(0, 8) : [],
      hostMark: mark && host ? mark('host', host) : null,
      ...(maybe ? { maybe: true as const } : {}),
    });
  }
  const order = (b: FoundAppleTv) => [b.name.toLowerCase(), b.maybe ? '1' : '0', b.models[0], b.name].join('\u0000');
  boxes.sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const said = (n: Names): FieldNames => ({ known: [...n.known].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, spelled]) => spelled), other: n.other.size });
  const both = (r: Record<Service, Names>) => ({ companion: said(r['_companion-link']), airplay: said(r['_airplay']) });
  return { boxes: boxes.slice(0, 20), others, unread: g.unread, fields: both(names), strangers: { ...strangers, fields: both(strange) } };
}

// --- every device at home (devices-1) ----------------------------------------------------------------------------
/**
 * One device at home as its answers say it: every device, not only Apple TVs. Its services of one host are one
 * device. What it can take is read from its own bits: AirPlay's `features` (pyatv, `AirPlayFlags`: bit 0 video,
 * bit 49 video v2, bit 9 audio) and Cast's `ca` (Google's Open Screen: bit 0 video out, bit 2 audio out).
 */
export interface FoundDevice {
  /** The name it shows: its AirPlay or Companion name, or the name Cast shows (`fn`); null when it said none. */
  name: string | null;
  services: ('companion' | 'airplay' | 'googlecast')[];
  /** Its model as it says it (an Apple TV's, AirPlay's `model` or Cast's `md`); null: not said. */
  model: string | null;
  appleTv: boolean;
  /** AirPlay's `manufacturer` (a TV or a speaker of another maker). */
  manufacturer: string | null;
  /** From AirPlay's features: takes video, takes sound; null when it sent no features. */
  airplayVideo: boolean | null;
  airplayAudio: boolean | null;
  /** From Cast's capability bits: video out, sound out; null when it sent none. */
  castVideo: boolean | null;
  castAudio: boolean | null;
  /** Cast's capability bits as it says them (`ca`), for the report and the device's kind; null when it sent none. */
  castCaps?: number | null;
  /** Inside Core only (joining services and an LG found another way). NEVER printed, never sent to the page. */
  addresses: string[];
  /** A mark of an identifier it announces (see `Marker`), or null. */
  mark: string | null;
  /** The port of its Google Cast service (SRV), for connecting inside Core; never printed, never stored. */
  castPort?: number | null;
}
/** Apple's phones, tablets and computers by their model identifiers: no place to play a film to. */
const PERSONAL = /^(iPhone|iPad|iPod|Mac|MacBook|iMac|Macmini|MacPro|Mac ?Studio|MacStudio)/i;
const bit = (raw: Raw | undefined, n: number): boolean | null => {
  if (!raw) return null;
  const [low, high] = raw.split(',').map((x) => BigInt(x));
  const all = (high ?? 0n) * 2n ** 32n + low;
  return ((all >> BigInt(n)) & 1n) === 1n;
};
/**
 * Every device among the answers, one per host (a service that named no host is one device of its own). Plus the
 * names of the fields each service sent, for the report. Bounded as `gather` is.
 */
export function readDevices(packets: Buffer[], mark: Marker | null = null): { devices: FoundDevice[]; computers: number; fields: { companion: FieldNames; airplay: FieldNames; googlecast: FieldNames } } {
  const g = gather(packets, mark);
  const groups = new Map<string, Instance[]>();
  let loose = 0;
  for (const inst of g.instances.values()) {
    const k = inst.host ?? `\u0000loose${loose++}`;
    groups.set(k, [...(groups.get(k) ?? []), inst]);
  }
  const names: Record<Service, Names> = { '_companion-link': { known: new Map(), other: new Set() }, '_airplay': { known: new Map(), other: new Set() }, '_googlecast': { known: new Map(), other: new Set() } };
  const devices: FoundDevice[] = [];
  let computers = 0;
  for (const [host, list] of groups) {
    for (const inst of list) {
      for (const [k, n] of inst.names.known) if (!names[inst.service].known.has(k)) names[inst.service].known.set(k, n);
      for (const n of inst.names.other) if (names[inst.service].other.size < 40) names[inst.service].other.add(n);
    }
    const companion = list.find((i) => i.service === '_companion-link');
    const airplay = list.find((i) => i.service === '_airplay');
    const cast = list.find((i) => i.service === '_googlecast');
    // What is no place to play a film: a host with neither AirPlay nor Google Cast (iPhones, iPads and Macs answer the
    // Apple TVs' Companion service), and an Apple phone, tablet or computer even with AirPlay (a Mac takes AirPlay
    // too). Counted for the report, never listed: the family's phones by name have no place on the card.
    const anyModel = companion?.fields?.anyModel ?? airplay?.fields?.anyModel ?? cast?.fields?.anyModel ?? '';
    if ((!airplay && !cast) || PERSONAL.test(anyModel)) {
      computers++;
      continue;
    }
    const appleModel = companion?.fields?.model ?? airplay?.fields?.model ?? null;
    const features = airplay?.fields?.raw.features;
    const caps = cast?.fields?.castCaps;
    // A Cast record's own name carries its id: never shown. Its name is the one it shows (`fn`).
    const name = companion?.shown ?? airplay?.shown ?? cast?.fields?.castName ?? null;
    devices.push({
      name: name ? name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 60) || null : null,
      services: [companion ? 'companion' : null, airplay ? 'airplay' : null, cast ? 'googlecast' : null].filter((x): x is 'companion' | 'airplay' | 'googlecast' => !!x),
      model: appleModel ?? airplay?.fields?.anyModel ?? cast?.fields?.anyModel ?? null,
      appleTv: !!appleModel,
      manufacturer: airplay?.fields?.manufacturer ?? null,
      airplayVideo: airplay ? (bit(features, 0) === null ? null : bit(features, 0) || bit(features, 49)) : null,
      airplayAudio: airplay ? bit(features, 9) : null,
      castVideo: cast && caps !== undefined ? (caps & 1) === 1 : null,
      castAudio: cast && caps !== undefined ? (caps & 4) === 4 : null,
      castCaps: cast && caps !== undefined ? caps : null,
      addresses: host.startsWith('\u0000') ? [] : [...(g.hosts.get(host) ?? [])],
      mark: [...(airplay?.fields?.marks ?? []), ...(cast?.fields?.marks ?? []), ...(companion?.fields?.marks ?? [])][0] ?? null,
      castPort: cast?.port ?? null,
    });
  }
  const said = (n: Names): FieldNames => ({ known: [...n.known].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, spelled]) => spelled), other: n.other.size });
  return { devices: devices.slice(0, 60), computers, fields: { companion: said(names['_companion-link']), airplay: said(names['_airplay']), googlecast: said(names['_googlecast']) } };
}

// --- asking -----------------------------------------------------------------------------------------------------
function writeName(labels: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const l of labels) {
    const b = Buffer.from(l, 'utf8').subarray(0, 63);
    parts.push(Buffer.from([b.length]), b);
  }
  return Buffer.concat([...parts, Buffer.from([0])]);
}
/** One DNS question packet. Each question carries the "answer me directly" bit (RFC 6762, 5.4). Nothing of this Mac is in it. */
function questionPacket(asks: { labels: string[]; type: number }[]): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(asks.length, 4);
  return Buffer.concat([head, ...asks.map((a) => Buffer.concat([writeName(a.labels), Buffer.from([0, a.type, 0x80, 0x01])]))]);
}
/** The question: who offers the two services? */
export function firstQuestion(): Buffer {
  return questionPacket(SERVICES.map((s) => ({ labels: [s, '_tcp', 'local'], type: PTR })));
}
/**
 * What is still missing after the first answers, as one more question, or null when nothing is: the host and the
 * fields of a device that only named itself, the address of a host that said none. (A device should send all of
 * it with its first answer; whether every one does is not known.)
 */
export function followUp(packets: Buffer[]): Buffer | null {
  const g = gather(packets);
  const asks: { labels: string[]; type: number }[] = [];
  for (const inst of g.instances.values()) {
    if (!inst.host) asks.push({ labels: inst.labels, type: SRV });
    if (!inst.fields) asks.push({ labels: inst.labels, type: TXT });
    // An address is wanted of every device: the list of devices at home joins a box's services, and an LG TV found
    // another way, by it (inside Core only).
    if (inst.host && inst.hostLabels && !g.hosts.has(inst.host)) asks.push({ labels: inst.hostLabels, type: A }, { labels: inst.hostLabels, type: AAAA });
  }
  // One packet that fits any network: what does not fit is not asked.
  let size = 12;
  const fit = asks.filter((a) => (size += writeName(a.labels).length + 4) <= 1400);
  return fit.length ? questionPacket(fit) : null;
}
/** The questions inside a question packet (for tests and for reading one's own packets). */
export function parseQuestion(buf: Buffer): { name: string; type: number; direct: boolean }[] {
  const out: { name: string; type: number; direct: boolean }[] = [];
  try {
    let pos = 12;
    for (let q = buf.readUInt16BE(4); q > 0; q--) {
      const n = readName(buf, pos);
      out.push({ name: n.labels.join('.'), type: buf.readUInt16BE(n.next), direct: !!(buf[n.next + 2] & 0x80) });
      pos = n.next + 4;
    }
  } catch {
    /* a cut packet: what was read */
  }
  return out;
}

/** What the Mac's side brings back: on how many network ports the question went out, and the raw answers. */
export interface Asked {
  ports: number;
  packets: Buffer[];
  /** Why the question could not be sent: an error's code or a few plain words, never an error's own text (it can name an address). */
  failed?: string;
}
const codeOf = (err: unknown) => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[A-Z][A-Z0-9_]{2,24}$/.test(c) ? c : 'an error';
};

/**
 * The Mac's side: sends the question from a port of its own on each of the Mac's network ports (en0, en1, …),
 * once more after half a second, and then and at 1.2 s asks for whatever is still missing; it gathers the
 * answers until `ms` is over.
 * Every socket is closed at the end, whatever happened. Off a Mac (the tests' Linux) nothing is opened or sent.
 * Not tried on a Mac yet: macOS's own Bonjour holds port 5353, and a question from another port is expected to
 * be allowed, as Core's other look-ups on the network are (the TVs' SSDP, Plex's GDM).
 */
export async function askOnMac(ms: number, more: (packets: Buffer[]) => Buffer | null, platform: string = process.platform): Promise<Asked | null> {
  if (platform !== 'darwin') return null;
  const GROUP = [224, 0, 0, 251].join('.');
  const own = Object.entries(os.networkInterfaces())
    .filter(([name]) => name.startsWith('en'))
    .flatMap(([, list]) => list ?? [])
    .filter((n) => n.family === 'IPv4' && !n.internal)
    .map((n) => n.address)
    .slice(0, 4);
  if (!own.length) return { ports: 0, packets: [], failed: 'no network port to ask on' };
  const packets: Buffer[] = [];
  const sockets: dgram.Socket[] = [];
  const timers: NodeJS.Timeout[] = [];
  const ready = new Set<dgram.Socket>();
  let ports = 0;
  let failed: string | undefined;
  const send = (sock: dgram.Socket, q: Buffer | null, count = false) => {
    if (!q) return;
    try {
      sock.send(q, 5353, GROUP, (err) => {
        if (err) failed ??= codeOf(err);
        else if (count) ports++;
      });
    } catch (err) {
      failed ??= codeOf(err);
    }
  };
  try {
    await new Promise<void>((resolve) => {
      for (const address of own) {
        let sock: dgram.Socket;
        try {
          sock = dgram.createSocket({ type: 'udp4' });
        } catch (err) {
          // One port that cannot be opened does not stop the others.
          failed ??= codeOf(err);
          continue;
        }
        sockets.push(sock);
        sock.on('error', (err) => (failed ??= codeOf(err)));
        // A flood is not kept: 400 answers at most, none larger than a network packet can be.
        sock.on('message', (m) => void (packets.length < 400 && m.length <= 9000 && packets.push(m)));
        sock.bind(0, address, () => {
          try {
            sock.setMulticastInterface(address);
            sock.setMulticastTTL(255);
          } catch (err) {
            failed ??= codeOf(err);
          }
          try {
            ready.add(sock);
            send(sock, firstQuestion(), true);
          } catch (err) {
            failed ??= codeOf(err);
          }
        });
      }
      // Whatever breaks inside a timer is swallowed here: an error nobody catches would stop Core.
      const again = (first: boolean) => {
        try {
          const q = more(packets);
          for (const sock of ready) {
            if (first) send(sock, firstQuestion());
            send(sock, q);
          }
        } catch {
          /* the look goes on with what it has */
        }
      };
      timers.push(setTimeout(() => again(true), 500), setTimeout(() => again(false), 1200), setTimeout(resolve, ms));
    });
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const sock of sockets) {
      try {
        sock.close();
      } catch {
        /* never opened, or closed by its own error */
      }
    }
  }
  return { ports, packets, ...(failed && !ports ? { failed } : {}) };
}

export type Look =
  | { asked: false }
  | ({ asked: true; ports: number; answers: number; failed?: string; late?: boolean; devices?: ReturnType<typeof readDevices> } & Answers);

/**
 * One look for the Apple TVs. Made only when a report is built; two reports at once share one look; it ends
 * within 3 seconds whatever the network does; it never throws; nothing of it is kept afterwards.
 */
export class AppleTvLook {
  /** The whole look's limit. The Mac's side gathers for a little less, so it ends, and closes its sockets, by itself. */
  private limitMs = 3000;
  /** The Mac's side; tests put their own here. */
  private ask: (ms: number, more: (packets: Buffer[]) => Buffer | null) => Promise<Asked | null> = askOnMac;
  private flying: Promise<Look> | null = null;
  /** Set by the pairing's store once Core is up (see `Marker`); null: no box is marked. */
  mark: Marker | null = null;

  look(): Promise<Look> {
    this.flying ??= this.once().finally(() => (this.flying = null));
    return this.flying;
  }

  private async once(): Promise<Look> {
    const nobody = () => ({ companion: { known: [], other: 0 }, airplay: { known: [], other: 0 } });
    const none: Answers = { boxes: [], others: 0, unread: 0, fields: nobody(), strangers: { companion: 0, airplay: 0, oddModel: 0, noModel: 0, fields: nobody() } };
    let timer: NodeJS.Timeout | undefined;
    try {
      const asked = await Promise.race([
        Promise.resolve().then(() => this.ask(Math.max(1, this.limitMs - 200), followUp)),
        new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), this.limitMs))),
      ]);
      if (asked === null) return { asked: false };
      if (asked === 'late') return { asked: true, ports: 0, answers: 0, late: true, ...none };
      // The same answers read twice: the Apple TVs (the pairing's), and every device at home (devices-1's list).
      return { asked: true, ports: asked.ports, answers: asked.packets.length, ...(asked.failed ? { failed: asked.failed } : {}), ...readAnswers(asked.packets, this.mark), devices: readDevices(asked.packets, this.mark) };
    } catch (err) {
      return { asked: true, ports: 0, answers: 0, failed: codeOf(err), ...none };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The one look of this Core (the report's). */
export const appleTvLook = new AppleTvLook();
