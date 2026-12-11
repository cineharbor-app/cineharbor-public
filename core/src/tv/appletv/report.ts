/**
 * The report's section on the Apple TVs of the home: what each one is, and what Plex says about a player on it.
 * A reader only: nothing is stored, nothing is changed, nothing is sent to an Apple TV beyond the Bonjour
 * question (`mdns.ts`).
 *
 * Every word printed here is on a short list: the box's own name (as the TVs' section prints the TVs' names),
 * its model, its tvOS version, the pairing word, and from Plex the app's name, version, platform, capabilities
 * and the state of a viewing. Each is cut and cleaned to the letters it may hold; a text shaped like an address,
 * a host name or an identifier is not printed whatever field it came in; capabilities, states and decisions are
 * printed only when they are words Plex is known to use. An address is used to find the Plex player of a box and
 * is never printed.
 */
import { appleTvModel } from './models.ts';
import { sameAddress, type Look, type FoundAppleTv } from './mdns.ts';

/** A player in Plex's `/clients` list: only what is read here. */
export interface PlexClientSaid {
  address?: unknown;
  host?: unknown;
  product?: unknown;
  version?: unknown;
  platform?: unknown;
  protocolCapabilities?: unknown;
}
/** A viewing in Plex's `/status/sessions`: only what is read here. */
export interface PlexSessionSaid {
  Player?: { address?: unknown; product?: unknown; version?: unknown; platform?: unknown; state?: unknown };
  TranscodeSession?: { videoDecision?: unknown };
  Media?: { Part?: { decision?: unknown }[] }[];
}
/** What Plex said; a list that is null did not come. */
export interface PlexSaid {
  clients: PlexClientSaid[] | null;
  sessions: PlexSessionSaid[] | null;
}

/**
 * Is this text shaped like something that tells where or which a device is: an IPv4 address, a hardware address
 * (six pairs with ":", "-", "_" or "/", or twelve hex digits standing alone), an IPv6 address (also written with
 * "-"), a host name of a home network (".local", ".lan", ".home"), or a long run of hex digits (an identifier
 * or a key)? Such a text is never printed, wherever it came from. `versionLike` lets three numbers with dots
 * through ("1.40.2"): fine where a version is expected, the start of an address anywhere else.
 */
function shapedLikeAddress(text: string, hexRun: number, versionLike = false): boolean {
  return (
    /\d{1,3}(\.\d{1,3}){3}/.test(text) ||
    (!versionLike && /\d{1,3}(\.\d{1,3}){2}/.test(text)) ||
    /(?<![0-9a-z])([0-9a-f]{2}[:_/-]){5}[0-9a-f]{2}(?![0-9a-z])/i.test(text) ||
    /(?<![0-9a-z])[0-9a-f]{12}(?![0-9a-z])/i.test(text) ||
    /(?<![0-9a-z])[0-9a-f]{0,4}([:-]{1,2}[0-9a-f]{1,4}){2,}(?![0-9a-z])/i.test(text) ||
    /\.(local|lan|home)(?![a-z])/i.test(text) ||
    new RegExp(`[0-9a-f]{${hexRun},}`, 'i').test(text)
  );
}

/**
 * A box's own name, made safe for one line: no line breaks or control bytes, none of the characters that turn
 * the direction of the text (a name could be made to read backwards) or that nobody sees (zero-width ones: they
 * could hide an address from the rule below), straight quotes turned, cut. A name that is itself shaped like an
 * address is not printed.
 */
function shown(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const t = text.replace(/[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/"/g, "'").replace(/\s+/g, ' ').trim();
  if (shapedLikeAddress(t, 16, true)) return '(a name shaped like an address: not printed)';
  return `"${t.length > max ? `${t.slice(0, max)}…` : t}"`;
}
/** Kept back, not missing: the caller says so in the line ("not printed"), never "not said". */
const WITHHELD: unique symbol = Symbol('withheld');
/**
 * A product name, a version or a platform from Plex: letters, digits and a few signs, cut. Null when it was not
 * said; WITHHELD when it is shaped like an address, judged both as given and as it would be printed (the cleaning
 * drops signs, and what is left can be an address the given text did not look like).
 */
const word = (v: unknown, versionLike = false, max = 32): string | null | typeof WITHHELD => {
  if (typeof v !== 'string') return null;
  const clean = v.replace(/[^A-Za-z0-9 ._()-]/g, '').replace(/ +/g, ' ').trim();
  if (!clean) return null;
  if (shapedLikeAddress(v, 12, versionLike) || shapedLikeAddress(clean, 12, versionLike)) return WITHHELD;
  return clean.slice(0, max);
};
// The words Plex is known to use. Any other word is not printed: only that there was one.
const CAPABILITIES = ['timeline', 'playback', 'navigation', 'mirror', 'playqueues', 'provider-playback'];
const STATES = ['playing', 'paused', 'buffering', 'stopped'];
const DECISIONS = ['directplay', 'directstream', 'copy', 'transcode'];
const UNKNOWN_WORD = 'a word not known here';
/** One word from a list of known ones; null when nothing was said; UNKNOWN_WORD for any other. */
const known = (v: unknown, list: string[]): string | null => (typeof v !== 'string' || !v ? null : list.includes(v.toLowerCase()) ? v.toLowerCase() : UNKNOWN_WORD);
const kept = (what: string) => `(${what} not printed: shaped like an address)`;
/** One of Plex's three words about an app: as said, `missing` when not said, and said to be kept back when it is. */
const part = (v: unknown, what: string, missing: string, versionLike = false): string => {
  const w = word(v, versionLike);
  return w === WITHHELD ? kept(what) : (w ?? missing);
};
const app = (p: { product?: unknown; version?: unknown; platform?: unknown }) => {
  const platform = part(p.platform, 'platform', '');
  return `${part(p.product, 'product', 'product not said')} ${part(p.version, 'version', '(version not said)', true)}${platform ? ` / ${platform}` : ''}`;
};
const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;
const PAIRING = { possible: 'possible', off: 'switched off on the Apple TV', 'not offered': 'not offered (the box does not say it takes a code)', 'not said': 'not said' } as const;

/** What Plex says about the box: matched by address inside Core, never by name (two boxes may share one). */
function plexLines(box: FoundAppleTv, plex: PlexSaid | null): string[] {
  if (!plex?.clients) return ['Plex on it: not known (Plex did not answer)'];
  if (!box.addresses.length) return ['Plex on it: not known (the box did not say where it is)'];
  const here = (v: unknown) => typeof v === 'string' && v !== '' && box.addresses.includes(sameAddress(v));
  const out: string[] = [];
  // An empty place in a list (Plex sends none; a broken answer might) is passed over.
  const client = plex.clients.find((c) => c && typeof c === 'object' && (here(c.address) || here(c.host)));
  if (!client) out.push('Plex on it: none listed');
  else {
    const said = (typeof client.protocolCapabilities === 'string' ? client.protocolCapabilities : '').split(',').map((c) => c.trim().toLowerCase()).filter(Boolean).slice(0, 40);
    const caps = said.filter((c) => CAPABILITIES.includes(c));
    const other = said.length - caps.length;
    out.push(`Plex on it: a player is listed, by its address (${app(client)}) · says it can be told to play: ${caps.includes('playback') ? 'yes' : 'no'} (capabilities: ${caps.join(',') || 'none said'}${other ? ` and ${other} other` : ''})`);
  }
  if (plex.sessions) {
    const s = plex.sessions.find((x) => x && typeof x === 'object' && here(x.Player?.address));
    const state = known(s?.Player?.state, STATES);
    const picture = known(s?.TranscodeSession?.videoDecision, DECISIONS) ?? known(s?.Media?.[0]?.Part?.[0]?.decision, DECISIONS);
    out.push(`playing through Plex now: ${s ? `yes (${[app(s.Player ?? {}), state === UNKNOWN_WORD ? `state: ${state}` : state, picture ? `picture: ${picture}` : null].filter(Boolean).join(', ')})` : 'no'}`);
  }
  return out;
}

/**
 * The box's flag fields as it wrote them, and which bit decided the pairing word. Capability bits and a protocol
 * version: the same for every box of a model and a setting, so they tell nothing about which box this is (the
 * shapes they may have are in `mdns.ts`, `Raw`). Printed so that a pairing word that does not follow the box's
 * setting can be traced to the bit it was read from.
 */
function flagLines(box: FoundAppleTv): string[] {
  const raw = (v: string | false | undefined) => (v === undefined ? 'not said' : v === false ? 'not printed: odd value' : v);
  const flags = [`companion-link rpFl ${raw(box.said.rpFl)}`];
  // The airplay service's two only when it sent them.
  if (box.said.airplayFlags !== undefined) flags.push(`airplay flags ${raw(box.said.airplayFlags)}`);
  if (box.said.airplayFeatures !== undefined) flags.push(`airplay features ${raw(box.said.airplayFeatures)}`);
  const read = { off: 'bit 0x04 set → switched off', possible: 'bit 0x04 not set, bit 0x4000 set → possible', 'not offered': 'neither bit 0x04 nor bit 0x4000 set → not offered', 'not said': 'rpFl not said → not said' }[box.pairing];
  // Every box listed answered in this look: nothing is kept from an earlier one.
  return [`flags as the box says them: ${flags.join(' · ')}`, `read as: ${read}`, `answered in this look · companion-link rpVr ${raw(box.said.rpVr)}`];
}

/**
 * What the pairing (pairing.ts) says for the report, in fixed words: per box found whether it is paired here and how
 * the last check of its keys went, and after the boxes the paired ones that did not answer, the last pairing try
 * step by step and the last check. Never a key, a code, an identifier, an address or a mark.
 */
export type PairingSaid = (found: FoundAppleTv[]) => { of: (box: FoundAppleTv) => string; rest: string[] };

/** The section's lines, from one look, from what Plex said, and from the pairing's records when there is a pairing. */
export function appleTvLines(look: Look, plex: PlexSaid | null, pairing: PairingSaid | null = null): string[] {
  // The pairing is given the boxes of this look, so each paired record goes to one box of it at most.
  const said = pairing ? pairing(look.asked ? look.boxes : []) : null;
  const out = lookLines(look, plex, said);
  if (!said) return out;
  // The closing line stays the last one.
  const end = out[out.length - 1]?.startsWith('Not printed, on purpose') ? out.pop()! : null;
  out.push(...said.rest);
  if (end) out.push(end);
  return out;
}
function lookLines(look: Look, plex: PlexSaid | null, pairing: ReturnType<PairingSaid> | null): string[] {
  if (!look.asked) return ['not asked (this is not a Mac)'];
  // A look that did not end has learnt nothing: "not known", never "none found".
  if (look.late) return ['The look: it did not end within 3 s.', 'not known (the look did not end)'];
  const out: string[] = [];
  const sure = look.boxes.filter((b) => !b.maybe).length;
  const unsure = look.boxes.length - sure;
  const counts = [many(look.answers, 'answer', 'answers')];
  if (sure) counts.push(many(sure, 'Apple TV', 'Apple TVs'));
  if (unsure) counts.push(`and ${unsure} more that may be one of those`);
  if (look.others) counts.push(many(look.others, 'other device that is not an Apple TV', 'other devices that are not Apple TVs'));
  if (look.unread) counts.push(many(look.unread, 'answer that could not be read whole', 'answers that could not be read whole'));
  out.push(`The look: asked on ${many(look.ports, 'network port', 'network ports')}, for 3 s at most; ${counts.join(', ')}.`);
  // The names of fields (never their values): only names known to be an Apple TV's are spelled, each once as first
  // spelled; any other is counted. The line has an end: 40 names and 400 letters at most.
  const names = (title: string, f: { known: string[]; other: number }) => (f.known.length || f.other ? `${title}: ${[f.known.slice(0, 40).join(', '), f.other ? `${f.known.length ? 'and ' : ''}${many(f.other, 'other field name', 'other field names')}` : ''].filter(Boolean).join(' ')}` : null);
  const namesLine = (head: string, f: { companion: { known: string[]; other: number }; airplay: { known: string[]; other: number } }) => {
    const said = [names('companion-link', f.companion), names('airplay', f.airplay)].filter(Boolean).join(' · ');
    return said ? [`${head}: ${said.length > 400 ? `${said.slice(0, 400)}…` : said}`] : [];
  };
  if (!look.boxes.length) {
    if (look.answers === 0) {
      // Nothing was asked when no network port took the question: "not known", as for a look that did not end.
      if (look.failed) out.push(`none found (the question could not be sent: ${look.failed})`);
      else out.push(look.ports === 0 ? 'not known (the question went out on no network port)' : 'none found (no answer to the question)');
    } else if (look.others === 0) out.push('none found (answers came, and none could be read)');
    else {
      out.push(`none found (${many(look.others, 'device', 'devices')} answered; none says it is an Apple TV)`);
      // Something to go on when a real box spells its model another way than expected: counts in fixed words and
      // known field names, no value of any field.
      const st = look.strangers;
      out.push(`Of these: ${st.companion} answered companion-link, ${st.airplay} answered airplay; ${st.oddModel} sent a field named rpMd or model whose value is not shaped "AppleTV<n>,<n>"; ${st.noModel} sent no field of either name.`);
      out.push(...namesLine('Known field names among them (names only, never what they hold)', st.fields));
    }
    return out;
  }
  look.boxes.forEach((box, i) => {
    const [first, second] = box.models;
    const row = appleTvModel(first);
    // Not in the table: a box from before the table's first row (2015) has no AV1 decoder for sure; a newer one is not known.
    const old = Number(first.match(/^AppleTV(\d+),/)?.[1] ?? 99) <= 3;
    const lines = [
      `${shown(box.name, 40)}  says: ${first}${second ? ` (and ${second} on its other service)` : ''} · tvOS ${box.os ?? 'not said'}`,
      ...(box.maybe ? ['(may be the box above: this service did not name its host)'] : []),
      row
        ? `${row.name}, ${row.year} · AV1 decoder in hardware: ${row.av1 ? 'yes' : 'no'}${row.sure === 'high' ? '' : ' (not certain: this identifier was taken from reports before the launch)'}`
        : old
          ? 'generation: not known (the table does not hold this identifier; it is older than every row of it) · AV1 decoder in hardware: no'
          : 'generation: not known (the table does not hold this identifier) · AV1 decoder in hardware: not known',
      `pairing with a code: ${PAIRING[box.pairing]}`,
      ...(pairing ? [pairing.of(box)] : []),
      ...plexLines(box, plex),
      ...flagLines(box),
    ];
    out.push(...lines.map((l, n) => (n === 0 ? `  ${i + 1}. ${l}` : `     ${l}`)));
  });
  // Shows how the fields are really spelled, which nobody could try before the first report from a home with an Apple TV.
  out.push(...namesLine('Field names in the answers of the Apple TVs (known names only, never what they hold)', look.fields));
  out.push('Not printed, on purpose: addresses, hardware addresses, pairing identifiers, keys.');
  return out;
}

/**
 * The whole section. The look and the two questions to Plex run side by side, each with the same 3 s limit, so
 * the report is never more than those 3 s slower for it. Plex not connected, slow or silent is "not known".
 */
export async function appleTvSection(d: { look: () => Promise<Look>; plex: (() => Promise<PlexSaid>) | null; limitMs?: number; pairing?: PairingSaid | null }): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const plex = d.plex
    ? Promise.race([d.plex(), new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), d.limitMs ?? 3000)))])
        .catch(() => null)
        .finally(() => clearTimeout(timer))
    : Promise.resolve(null);
  const [look, said] = await Promise.all([d.look(), plex]);
  return appleTvLines(look, said, d.pairing ?? null).join('\n');
}

/** Plex's two lists, each null when it did not come. */
export async function plexSaid(plex: { raw: <T>(path: string) => Promise<T> }): Promise<PlexSaid> {
  const [cl, ses] = await Promise.all([
    plex.raw<{ MediaContainer?: { Server?: PlexClientSaid[] } }>('/clients').catch(() => null),
    plex.raw<{ MediaContainer?: { Metadata?: PlexSessionSaid[] } }>('/status/sessions').catch(() => null),
  ]);
  return { clients: cl?.MediaContainer ? (cl.MediaContainer.Server ?? []) : null, sessions: ses?.MediaContainer ? (ses.MediaContainer.Metadata ?? []) : null };
}
