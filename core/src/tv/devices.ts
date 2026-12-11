/**
 * Devices at home (devices-1): one list of every device CineHarbor could play to — the first step of AirPlay and
 * Google Cast. Nothing is played and nothing is sent to any device: one Bonjour question (the Apple TV look's, which
 * also asks for Google Cast) and the LG TVs' own search (SSDP), joined by address inside Core only.
 *
 * Each device: its kind, its shown name, what CineHarbor can do with it today (LG control, Apple TV control) and
 * what it could take later (AirPlay video, Google Cast video, or sound only). A device that did not answer a search
 * is "not seen now" with when it was last seen (rule 6: silence is not "gone"); it is kept in memory for a day, and
 * a restart of Core forgets it. One search at a time, a time limit, a search reused for a minute.
 */
import crypto from 'node:crypto';
import type { FieldNames, FoundDevice } from './appletv/mdns.ts';

export type DeviceKind = 'apple_tv' | 'airplay_tv' | 'airplay_audio' | 'cast_tv' | 'cast_audio' | 'lg';
/**
 * What is true today (devices-2): `lg_control` a paired LG TV is turned on and played on; `lg_setup` an LG TV not
 * paired yet; `cast_also` it also answers Google Cast (an LG TV: CineHarbor plays on it the LG way);
 * `apple_tv_control` a paired Apple TV is woken and Plex opened on it; `airplay_play` an Apple TV set up for AirPlay
 * plays films directly; `airplay_setup` one not set up yet; `cast_play` a Google Cast video device plays films (from
 * "Where to watch?"); `airplay_not` a TV of another maker with AirPlay: CineHarbor does not play to it;
 * `sound_only` a speaker: sound only, nothing played to it.
 */
export type Today = 'lg_control' | 'lg_setup' | 'cast_also' | 'apple_tv_control' | 'airplay_play' | 'airplay_setup' | 'cast_play' | 'airplay_not' | 'sound_only';
/** The card's groups, in its order. */
export type DeviceGroup = 'apple_tv' | 'cast' | 'lg' | 'airplay_tv' | 'speaker';
/** The kind in words: `cast_device` is named by its own Google model (`product`); `cast_screen` by a fixed list. */
export type DeviceLabel = 'apple_tv' | 'cast_device' | 'cast_screen' | 'cast_tv' | 'lg' | 'airplay_tv' | 'speaker';
export type Later = 'airplay_video' | 'cast_video' | 'airplay_audio' | 'cast_audio';
export interface DeviceView {
  /** A handle for the page (a mark, never an identifier or an address). */
  key: string;
  kind: DeviceKind;
  group: DeviceGroup;
  label: DeviceLabel;
  /** Google's own model of a `cast_device` (a product name, not anyone's): the kind in words. */
  product: string | null;
  name: string | null;
  model: string | null;
  /** A Google Cast device that is its own screen (a tablet, a hub): it has no "Connected to" (castForm). */
  ownScreen?: true;
  /** A Google Cast device's capability bits as it says them (`ca`), for the report: a number, never a name. */
  caps?: number;
  today: Today[];
  later: Later[];
  seenNow: boolean;
  /** When it was last seen (Core's clock); null: never seen since Core started (a stored LG TV). */
  lastSeen: number | null;
}
export interface DevicesView {
  devices: DeviceView[];
  searching: boolean;
  searchedAt: number | null;
  /** The last search could not be made (or told nothing in its time): nothing was taken as gone. */
  failed: boolean;
  now: number;
}
type Fields = { companion: FieldNames; airplay: FieldNames; googlecast: FieldNames };
export interface DeviceDeps {
  /** The Bonjour answers read as devices; null: no question could be asked (not a Mac). */
  look: () => Promise<{ devices: FoundDevice[]; computers: number; fields: Fields } | null>;
  /** The LG TVs that answer their own search now. */
  lgSearch: () => Promise<{ ip: string; usn: string; friendlyName?: string; model?: string }[]>;
  /** The LG TVs CineHarbor knows (named and maybe paired in Settings → TVs). */
  lgRecords: () => { id: string; ip: string; name: string; paired: boolean }[];
  /** Whether a paired Apple TV is at one of these addresses (the pairing's own look). */
  appleTvPaired: (addresses: string[]) => boolean;
  /** The Apple TV card's row at these addresses (its name inside Core: never sent to the page); null: none for sure. */
  appleTvRowAt?: (addresses: string[]) => string | null;
  /** Whether that row is set up for AirPlay now (read at each view: the card changes it without a new search). */
  airplaySetUp?: (row: string) => boolean;
  mark: ((kind: string, value: string) => string) | null;
  now?: () => number;
  limitMs?: number;
}

const DAY = 24 * 3600_000;
/** Google's devices that play films, named by their own model. */
const CAST_DEVICES = ['Chromecast', 'Chromecast Ultra', 'Chromecast with Google TV', 'Google TV Streamer'];
/**
 * What a Google Cast video device is, by the model it says (`md`): `player` a box or stick plugged into a TV (the
 * Chromecasts, the Google TV Streamer, and other makers' boxes), `tablet`, `display` (a hub or smart display with a
 * screen of its own) and `phone` are their own screen; `tv` any other model (a TV with Google Cast inside, or a box
 * Core cannot tell by its model). Only `player` and `tv` are given a path to the screen ("Connected to"): a device that
 * is its own screen has no TV input to turn to (backlog item 8), and an unknown model keeps it, as before.
 */
export type CastForm = 'player' | 'tablet' | 'display' | 'phone' | 'tv';
export function castForm(model: string | null | undefined): CastForm {
  const m = (model ?? '').trim();
  if (CAST_DEVICES.includes(m) || /chromecast|streamer|shield|\bbox\b|\bstick\b|fire ?tv/i.test(m)) return 'player';
  if (/tablet|\bpad\b|\btab\b/i.test(m)) return 'tablet';
  if (/nest hub|home hub|smart display|hub max|smart clock|link view/i.test(m)) return 'display';
  if (/phone/i.test(m)) return 'phone';
  return 'tv';
}
/** A device that is its own screen: no "Connected to", no path walked, a saved path ignored. */
export const ownScreen = (form: CastForm) => form === 'tablet' || form === 'display' || form === 'phone';
const GROUP_ORDER: DeviceGroup[] = ['apple_tv', 'cast', 'lg', 'airplay_tv', 'speaker'];
function groupOf(kind: DeviceKind): DeviceGroup {
  return kind === 'apple_tv' ? 'apple_tv' : kind === 'cast_tv' ? 'cast' : kind === 'lg' ? 'lg' : kind === 'airplay_tv' ? 'airplay_tv' : 'speaker';
}
function labelOf(kind: DeviceKind, model: string | null): { label: DeviceLabel; product: string | null } {
  if (kind === 'cast_tv' && model && CAST_DEVICES.includes(model)) return { label: 'cast_device', product: model };
  if (kind === 'cast_tv') return { label: ownScreen(castForm(model)) ? 'cast_screen' : 'cast_tv', product: null };
  return { label: kind === 'airplay_audio' || kind === 'cast_audio' ? 'speaker' : kind, product: null };
}
/** What is true today of a device of this kind (an Apple TV's AirPlay part is added at each view). */
function todayOf(kind: DeviceKind, o: { lgPaired?: boolean; appleTvPaired?: boolean; later: Later[] }): Today[] {
  if (kind === 'lg') return [o.lgPaired ? 'lg_control' : 'lg_setup', ...(o.later.includes('cast_video') ? (['cast_also'] as const) : [])];
  if (kind === 'apple_tv') return o.appleTvPaired ? ['apple_tv_control'] : [];
  if (kind === 'cast_tv') return ['cast_play'];
  if (kind === 'airplay_tv') return ['airplay_not'];
  return ['sound_only'];
}
const REUSE_MS = 60_000;
/** An Apple speaker by its model: HomePods and AirPort Express play sound only, whatever their feature bits say. */
const appleSpeaker = (model: string | null) => !!model && /^(AudioAccessory|AirPort|HomePod)/i.test(model);
const clean = (v: string | undefined | null) => (v ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, 60) || null : null);

/** What a found device is, and what it could take later, from its own bits (see `FoundDevice`). */
function classify(d: FoundDevice): { kind: DeviceKind; later: Later[] } | null {
  if (!d.services.includes('airplay') && !d.services.includes('googlecast')) return null;
  const later: Later[] = [];
  const speaker = appleSpeaker(d.model);
  if (d.airplayVideo && !speaker) later.push('airplay_video');
  else if (d.airplayAudio || speaker) later.push('airplay_audio');
  if (d.castVideo) later.push('cast_video');
  else if (d.castAudio) later.push('cast_audio');
  // An Apple TV by its model; a TV by its own video bit (AirPlay first, then Google Cast); anything else plays sound.
  let kind: DeviceKind;
  if (d.appleTv) kind = 'apple_tv';
  else if (d.services.includes('airplay') && d.airplayVideo && !speaker) kind = 'airplay_tv';
  else if (d.castVideo) kind = 'cast_tv';
  else if (d.services.includes('airplay')) kind = 'airplay_audio';
  else if (d.castAudio !== false) kind = 'cast_audio';
  else return null;
  return { kind, later };
}

export class DeviceList {
  private memory = new Map<string, DeviceView>();
  private flying: Promise<void> | null = null;
  private searchedAt: number | null = null;
  private failed = false;
  private fields: Fields | null = null;
  private now: () => number;
  constructor(private d: DeviceDeps) {
    this.now = d.now ?? (() => Date.now());
  }

  /** The list as known now; a search older than a minute (or none yet) starts one in the background. Answers at once. */
  view(): DevicesView {
    if (!this.flying && (this.searchedAt === null || this.now() - this.searchedAt >= REUSE_MS)) this.search().catch(() => {});
    // By kind (the card's groups), then seen now first, then by name.
    const devices = [...this.memory.values()]
      .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || Number(b.seenNow) - Number(a.seenNow) || (a.name ?? '').localeCompare(b.name ?? ''))
      .map((d) => {
        // An Apple TV's AirPlay part as its card says it now.
        if (d.kind !== 'apple_tv') return { ...d };
        const row = this.rows.get(d.key);
        const set = row ? !!this.d.airplaySetUp?.(row) : false;
        return { ...d, today: [...d.today.filter((x) => x !== 'airplay_play' && x !== 'airplay_setup'), set ? ('airplay_play' as const) : ('airplay_setup' as const)] };
      });
    return { devices, searching: !!this.flying, searchedAt: this.searchedAt, failed: this.failed, now: this.now() };
  }
  /** For State now: when the last search was, and how many were seen; from memory, asks nobody. */
  summary(): { searchedAt: number | null; seen: number; notSeen: number; searching: boolean; failed: boolean } {
    const all = [...this.memory.values()];
    return { searchedAt: this.searchedAt, seen: all.filter((d) => d.seenNow).length, notSeen: all.filter((d) => !d.seenNow).length, searching: !!this.flying, failed: this.failed };
  }
  /** The TVs with Google Cast of the last search (`cast_tv`): their marks, names, models and what each is (castForm). */
  castTvs(): { key: string; name: string | null; model: string | null; form: CastForm }[] {
    return [...this.memory.values()].filter((d) => d.kind === 'cast_tv').map((d) => ({ key: d.key, name: d.name, model: d.model, form: castForm(d.model) }));
  }
  /**
   * Whether a Google Cast device (by its mark) is its own screen, as the last search knows it. Not known (not found
   * since Core started): false, as before; a play needs it found, so a play on it always knows.
   */
  ownScreen(key: string): boolean {
    const d = this.memory.get(key);
    return !!d && d.kind === 'cast_tv' && ownScreen(castForm(d.model));
  }
  /**
   * Where a Cast TV is now, by its mark, on a fresh look (a TV may have a new address since the list): its address
   * (IPv4 first: the film's address on Core is built from the one the TV is reached on), its Cast port (8009 when not
   * said) and its model. For playing to it, inside Core only: never printed, never kept, never sent to the page. Null
   * when it is not found, is not a Cast TV, or the look told nothing.
   */
  async castTarget(key: string): Promise<{ host: string; port: number; model: string | null; caps?: number | null } | null> {
    const limit = this.d.limitMs ?? 6000;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), limit)));
    const found = await Promise.race([this.d.look().catch(() => null), late]).finally(() => clearTimeout(timer));
    if (!found) return null;
    const unnamed = new Map<string, number>();
    for (const dev of found.devices) {
      const sorted = classify(dev);
      if (!sorted) continue;
      // The same key as the list gives it (`once`): its mark, or its kind, name and address made unreadable.
      const base = `${sorted.kind}:${dev.name ?? dev.model ?? ''}:${[...dev.addresses].sort().join(',')}`;
      const n = unnamed.get(base) ?? 0;
      unnamed.set(base, n + 1);
      if (sorted.kind !== 'cast_tv' || (dev.mark ?? this.key('device', `${base}:${n}`)) !== key) continue;
      const host = dev.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? dev.addresses[0];
      return host ? { host, port: dev.castPort || 8009, model: dev.model, caps: dev.castCaps ?? null } : null;
    }
    return null;
  }
  /** The field names each service sent at the last search, for the report (names only). */
  fieldNames(): Fields | null {
    return this.fields;
  }

  /** The search under way, or a new one when the last is a minute old or more (single flight, a time limit). Never throws. */
  search(): Promise<void> {
    if (!this.flying && this.searchedAt !== null && this.now() - this.searchedAt < REUSE_MS) return Promise.resolve();
    this.flying ??= this.once()
      .catch(() => {})
      .finally(() => (this.flying = null));
    return this.flying;
  }

  /**
   * A handle for the page: the pairing's keyed mark, or (with none yet) a hash keyed with a secret of this run of
   * Core; never the value itself (a value can hold an address).
   */
  private salt = crypto.randomBytes(16);
  private key(kind: string, value: string): string {
    return this.d.mark?.(kind, value) || crypto.createHmac('sha256', this.salt).update(`${kind}:${value}`).digest('hex').slice(0, 12);
  }
  /** Each Apple TV's card row, by the device's key (inside Core only). */
  private rows = new Map<string, string>();
  /** The LG TVs seen only by their own search at its last answer (kept as they are when it fails). */
  private lgOnly = new Set<string>();
  /** Phones, tablets and computers the last search found (counted, never listed). */
  private computerCount = 0;
  computers(): number {
    return this.computerCount;
  }

  private async once(): Promise<void> {
    const limit = this.d.limitMs ?? 6000;
    let timer: NodeJS.Timeout | undefined;
    // Not unref'd: it is what ends a search the network never answers, and it is cleared when the search ends.
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), limit)));
    const [looked, lgs] = await Promise.all([
      Promise.race([this.d.look().catch(() => null), late]),
      Promise.race([this.d.lgSearch().catch(() => null), late]),
    ]).finally(() => clearTimeout(timer));
    const now = this.now();
    this.searchedAt = now;
    const found = looked && looked !== 'late' ? looked : null;
    const lgFound = lgs && lgs !== 'late' ? lgs : null;
    // The Bonjour search could not be made, or told nothing in its time: it says nothing (rule 6). What was seen stays
    // as it was, and nothing is taken as gone.
    this.failed = !found;
    if (!found) return;
    this.fields = found.fields;
    this.computerCount = found.computers;
    // Everything known is "not seen now" until this search says otherwise; but an LG TV seen only by its own search
    // stays as it was when that search did not answer (rule 6).
    for (const v of this.memory.values()) if (lgFound || !this.lgOnly.has(v.key)) v.seenNow = false;
    const records = this.d.lgRecords();
    const seen: DeviceView[] = [];
    const usedLg = new Set<string>();
    const unnamed = new Map<string, number>();
    for (const dev of found.devices) {
      const sorted = classify(dev);
      // A device of no kind CineHarbor knows is never given one by default.
      if (!sorted) continue;
      const { kind, later } = sorted;
      // The same box as an LG TV: one that answered the LG's own search at this address, or one that says it is an
      // LG. A stored TV's address is only the last it had: a TV that is off must not be taken for whatever now has it.
      const lgAnswer = (lgFound ?? []).find((l) => dev.addresses.includes(l.ip));
      const saysLg = /\bLG\b/i.test(dev.manufacturer ?? '');
      // Its own id first: with two stored LG TVs, an old address of the other must never win over the one that answered.
      // An LG that answered gave its own id: only that id names it (an id no stored TV has is another TV, R-5). The
      // address only when no LG answered at all and the device says it is an LG.
      const record = lgAnswer ? records.find((r) => r.id === lgAnswer.usn) : saysLg ? records.find((r) => dev.addresses.includes(r.ip)) : undefined;
      if (lgAnswer || record) {
        const id = record?.id ?? lgAnswer!.usn;
        usedLg.add(id);
        seen.push({ key: this.key('lg', id), kind: 'lg', group: 'lg', label: 'lg', product: null, name: clean(record?.name) ?? clean(lgAnswer?.friendlyName) ?? dev.name, model: dev.model ?? clean(lgAnswer?.model), today: todayOf('lg', { lgPaired: record?.paired, later }), later, seenNow: true, lastSeen: now });
        continue;
      }
      // No identifier: kind, name and address (made unreadable by the key), and a count for two of one host.
      const base = `${kind}:${dev.name ?? dev.model ?? ''}:${[...dev.addresses].sort().join(',')}`;
      const n = unnamed.get(base) ?? 0;
      unnamed.set(base, n + 1);
      const key = dev.mark ?? this.key('device', `${base}:${n}`);
      if (kind === 'apple_tv') {
        const row = this.d.appleTvRowAt?.(dev.addresses) ?? null;
        if (row) this.rows.set(key, row);
        else this.rows.delete(key);
      }
      seen.push({
        key,
        kind,
        group: groupOf(kind),
        ...labelOf(kind, dev.model),
        name: dev.name,
        model: dev.model,
        ...(kind === 'cast_tv' && ownScreen(castForm(dev.model)) ? { ownScreen: true as const } : {}),
        ...(kind === 'cast_tv' && typeof dev.castCaps === 'number' ? { caps: dev.castCaps } : {}),
        today: todayOf(kind, { appleTvPaired: kind === 'apple_tv' && this.d.appleTvPaired(dev.addresses), later }),
        later,
        seenNow: true,
        lastSeen: now,
      });
    }
    // LG TVs that answered only their own search.
    if (lgFound) this.lgOnly.clear();
    for (const l of lgFound ?? []) {
      // It answered the LG's own search: its address is its own now.
      // Its own id only: an id no stored TV has is another TV, whatever address it has now (R-5).
      const record = records.find((r) => r.id === l.usn);
      const id = record?.id ?? l.usn;
      if (usedLg.has(id)) continue;
      usedLg.add(id);
      const key = this.key('lg', id);
      this.lgOnly.add(key);
      seen.push({ key, kind: 'lg', group: 'lg', label: 'lg', product: null, name: clean(record?.name) ?? clean(l.friendlyName), model: clean(l.model), today: todayOf('lg', { lgPaired: record?.paired, later: [] }), later: [], seenNow: true, lastSeen: now });
    }
    for (const v of seen) this.memory.set(v.key, v);
    // The LG TVs CineHarbor knows that did not answer: listed as not seen now (never seen since Core started).
    for (const r of records) {
      const key = this.key('lg', r.id);
      if (usedLg.has(r.id) || this.memory.has(key)) continue;
      this.memory.set(key, { key, kind: 'lg', group: 'lg', label: 'lg', product: null, name: clean(r.name), model: null, today: todayOf('lg', { lgPaired: r.paired, later: [] }), later: [], seenNow: false, lastSeen: null });
    }
    // Kept for a day after it was last seen (only memory: a restart forgets it).
    for (const [k, v] of this.memory) if (!v.seenNow && v.lastSeen !== null && now - v.lastSeen > DAY) (this.memory.delete(k), this.rows.delete(k));
  }
}

/** Google's own Cast models, printed only when a device says one of them exactly (a model can carry a name). */
const CAST_MODELS = ['Chromecast', 'Chromecast Ultra', 'Chromecast with Google TV', 'Google TV Streamer', 'Google Home', 'Google Home Mini', 'Google Nest Mini', 'Nest Audio', 'Google Nest Hub', 'Google Nest Hub Max', 'Chromecast Audio', 'Pixel Tablet', 'Google Pixel Tablet'];
const FORM_WORDS: Record<CastForm, string> = {
  player: 'a player plugged into a TV (it has "Connected to")',
  tablet: 'a tablet: its own screen (no "Connected to")',
  display: 'a screen of its own, a hub (no "Connected to")',
  phone: 'a phone: its own screen (no "Connected to")',
  tv: 'a TV with Google Cast, or a model not known (it has "Connected to")',
};
const KIND_WORDS: [DeviceKind, string][] = [
  ['apple_tv', 'Apple TV'],
  ['airplay_tv', 'TV with AirPlay'],
  ['airplay_audio', 'AirPlay speaker'],
  ['cast_tv', 'TV with Google Cast'],
  ['cast_audio', 'Google Cast speaker'],
  ['lg', 'LG TV'],
];
/**
 * The report's lines: the last search, the devices by kind, their models (a model is no one's name), and the names
 * of the fields each service sent. Never a device's name, an identifier or an address.
 */
export function deviceLines(v: DevicesView, fields: Fields | null, computers = 0): string[] {
  const now = v.devices.filter((d) => d.seenNow);
  const head = v.searchedAt === null ? 'The last search: none yet' : `The last search: ${Math.round((v.now - v.searchedAt) / 1000)} s ago${v.failed ? ' (it could not be made, or told nothing in its time)' : ''}; seen now: ${now.length}, not seen now: ${v.devices.length - now.length}`;
  // A model is printed only in a known shape (an identifier as Apple writes it, or letters and digits with no space):
  // a home-made receiver can put a name in its model. The others are counted.
  const all = [...new Set(v.devices.map((d) => d.model).filter((m): m is string => !!m))];
  const models = all.filter((m) => /^[A-Za-z]{2,20}\d{1,3},\d{1,3}$/.test(m) || /^(?=.*\d)[A-Za-z0-9-]{2,24}$/.test(m) || CAST_MODELS.includes(m)).sort();
  const others = all.length - models.length;
  const names = (label: string, f: FieldNames | undefined) => (f && (f.known.length || f.other) ? [`  field names, ${label}: ${f.known.join(', ') || 'none known'}${f.other ? ` (and ${f.other} other names, not printed)` : ''}`] : []);
  return [
    head,
    `  by kind: ${KIND_WORDS.map(([k, w]) => `${w} ${v.devices.filter((d) => d.kind === k).length}`).join(', ')}`,
    ...(all.length ? [`  models: ${models.join(', ') || 'none of a known shape'}${others ? ` (and ${others} other${others === 1 ? '' : 's'}, not printed)` : ''}`] : []),
    ...(computers ? [`  phones, tablets and computers (not listed): ${computers}`] : []),
    // Each Google Cast video device: its model (only when Google's own), its capability bits, and what Core takes it
    // for (castForm): whether it is its own screen decides "Connected to" and how its film is sent (items 8 and 9).
    ...v.devices
      .filter((d) => d.kind === 'cast_tv')
      .map((d, i) => `  Google Cast device ${i + 1}: ${d.model && CAST_MODELS.includes(d.model) ? d.model : 'a model not printed'}, capabilities ${typeof d.caps === 'number' ? d.caps : 'not said'}; ${FORM_WORDS[castForm(d.model)]}${d.seenNow ? '' : ' (not seen now)'}`),
    ...names('companion-link', fields?.companion),
    ...names('airplay', fields?.airplay),
    ...names('googlecast', fields?.googlecast),
  ];
}

/** The one list of this Core (made in server.ts). */
export const deviceList: { instance: DeviceList | null } = { instance: null };
