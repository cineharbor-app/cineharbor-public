import crypto from 'node:crypto';
import { inTransaction, type Db } from '../db.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { SecretsStore } from '../secrets.ts';
import type { Settings, SettingsStore } from '../settings.ts';

/**
 * Home's two stored values for the VPN, next to the choice (the settings) and its keys (the keys store), all in one
 * database (docs/STATE-MACHINES.md 1.13 I4).
 *
 * `vpn.tag`: the tag of the last write home took. A request of the page carries a tag of its own and the tag it was
 * made on: another tag at home means something was stored since the page last read (the request is stale), and its
 * own tag means it already arrived (a copy the browser sent again, or one whose answer was lost).
 *
 * `vpn.keyFor`: whose key is stored: `{ owner, print }` — the owner ('nordvpn' or 'other:<provider's name>') and a
 * short fingerprint of the private key it was named for — or 'unknown' (an install from before, whose stored values
 * do not say, or a key a page from before stored through the older route). Kept in the state store, not with the
 * keys: the report hides every value of the keys store wherever it meets it, and would hide the provider's name in
 * every line that has it.
 *
 * Whose key it is, is true only of the key it was named for. Anything may write a key without knowing of `vpn.keyFor`
 * (a version from before after an update is rolled back, a restore of the keys alone), so it is read only through
 * `whoseKey`, which compares the fingerprint with the key stored at that moment: any other key reads as 'unknown'.
 */
const TAG = 'vpn.tag';
const KEY_FOR = 'vpn.keyFor';
/**
 * `vpn.pskPair`: a short fingerprint of the private key and the preshared key stored together, written by every write
 * of this version that stores a preshared key, in the same transaction, and removed (stored as nothing) by every write
 * that stores a key without one. It does not depend on whose key it is ("unknown" may own a true pair). A version from
 * before knows nothing of a preshared key: after an update is rolled back it changes the private key and leaves the
 * preshared key of the provider before, which the engines would then start with. So at Core's start a preshared key
 * whose fingerprint is not the one of the pair stored now is cleared (`settlePresharedKey`).
 */
const PSK_PAIR = 'vpn.pskPair';

/** A tag as the page makes them; anything else is not one. */
export const isTag = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v);

export const storedTag = (state: StateStore): string | null => {
  const t = state.get<string>(TAG);
  return typeof t === 'string' ? t : null;
};

/**
 * A short fingerprint of a private key: it tells one key from another and cannot be turned back into the key. It is
 * still nobody's business: it never leaves home (no answer, no log line, no report says it).
 */
const keyPrint = (privateKey: string) =>
  crypto.createHash('sha256').update(`cineharbor vpn key owner\n${privateKey}`).digest('hex').slice(0, 12);

/**
 * Whose key is stored now: the owner named for the private key stored at this moment; 'unknown' when it was named for
 * another key, carries no fingerprint, is 'unknown', or no private key is stored; null when nothing was ever written.
 * The one reader of `vpn.keyFor`: keep, the picker's place, the VPN read and State now all ask it.
 */
export function whoseKey(d: { state: Pick<StateStore, 'get'>; secrets: { get: () => { wireguardPrivateKey?: string } } }): string | null {
  const v = d.state.get<unknown>(KEY_FOR);
  if (v === null || v === undefined) return null;
  const named = typeof v === 'object' ? (v as { owner?: unknown; print?: unknown }) : null;
  const key = d.secrets.get().wireguardPrivateKey;
  if (!named || typeof named.owner !== 'string' || !named.owner || named.owner === 'unknown' || !key) return 'unknown';
  return named.print === keyPrint(key) ? named.owner : 'unknown';
}

/** A short fingerprint of a private key together with its preshared key (a label of its own); never leaves home. */
const pairPrint = (privateKey: string, presharedKey: string) =>
  crypto.createHash('sha256').update(`cineharbor vpn preshared key pair\n${privateKey}\n${presharedKey}`).digest('hex').slice(0, 12);

/**
 * Notes, in the same transaction as a write of the keys, whether a preshared key was stored with its private key: the
 * pair's fingerprint when one is, nothing when the keys were written without one. Every writer of a preshared key
 * calls it (POST /api/vpn/use, POST /api/vpn/credentials): one left out would make a true pair look foreign.
 */
export function notePresharedPair(state: StateStore, keys: { wireguardPrivateKey?: string; wireguardPresharedKey?: string }) {
  state.set(PSK_PAIR, keys.wireguardPrivateKey && keys.wireguardPresharedKey ? pairPrint(keys.wireguardPrivateKey, keys.wireguardPresharedKey) : null);
}

/**
 * Whether a preshared key is stored that was not stored with the private key stored now (its fingerprint is absent or
 * is another pair's). The one judge of it: Core's start clears such a key, and State now marks one.
 */
export function presharedKeyStray(d: { state: Pick<StateStore, 'get'>; secrets: { get: () => { wireguardPrivateKey?: string; wireguardPresharedKey?: string } } }): boolean {
  const s = d.secrets.get();
  if (!s.wireguardPresharedKey) return false;
  if (!s.wireguardPrivateKey) return true;
  return d.state.get<unknown>(PSK_PAIR) !== pairPrint(s.wireguardPrivateKey, s.wireguardPresharedKey);
}

/**
 * At Core's start, before the engines can be started: a preshared key that was not stored with the private key stored
 * now is cleared, with its fingerprint, in one transaction — what the released route would have done had it known the
 * value ("stored with its private key, or cleared"). Returns whether it cleared one. Nothing else changes.
 */
export function settlePresharedKey(d: { db: Db; secrets: SecretsStore; state: StateStore }): boolean {
  if (!presharedKeyStray(d)) return false;
  inTransaction(d.db, () => {
    d.secrets.set({ wireguardPresharedKey: '' });
    d.state.set(PSK_PAIR, null);
  });
  return true;
}

/** Write in the same step (one transaction) as the write it marks. */
export const setTag = (state: StateStore, tag: string) => state.set(TAG, tag);
/** Names the owner of the private key written in this same transaction, by that key's fingerprint. */
export const nameKeyFor = (state: StateStore, owner: string, privateKey: string) => state.set(KEY_FOR, { owner, print: keyPrint(privateKey) });
/** Whose key is stored is not known (said, never guessed). */
export const unknownKeyFor = (state: StateStore) => state.set(KEY_FOR, 'unknown');

/** A tag made at home, for a write of a route that takes none (a page loaded before POST /api/vpn/use). */
export const newHomeTag = (state: StateStore) => setTag(state, `home-${crypto.randomUUID()}`);

/** Whose key a key stored for this choice is, or null when the choice takes no key (none, nothing, no name). */
export function keyForOf(vpn: Settings['vpn']): string | null {
  if (vpn.provider === 'nordvpn') return 'nordvpn';
  if (vpn.provider === 'other' && vpn.otherProvider) return `other:${vpn.otherProvider}`;
  return null;
}

/**
 * Whose key is stored, written once at the start of Core, before the routes listen, on an install from before that
 * has a key and never wrote whose. Only what agrees is named: NordVPN with no address (NordVPN's key never has one),
 * another provider with its name and an address; anything else is 'unknown', which the form may not keep.
 * It changes nothing the engines start with. Returns what is stored after it.
 */
export function settleKeyFor(d: { settings: SettingsStore; secrets: SecretsStore; state: StateStore }): string | null {
  const now = whoseKey(d);
  if (now) return now;
  const s = d.secrets.get();
  if (!s.wireguardPrivateKey) return null;
  const { vpn } = d.settings.get();
  const keyFor =
    vpn.provider === 'nordvpn' && !s.wireguardAddresses ? 'nordvpn' : vpn.provider === 'other' && vpn.otherProvider && s.wireguardAddresses ? `other:${vpn.otherProvider}` : 'unknown';
  // Named for the key read just above, in this same step (nothing is awaited here).
  if (keyFor === 'unknown') unknownKeyFor(d.state);
  else nameKeyFor(d.state, keyFor, s.wireguardPrivateKey);
  return keyFor;
}

/** Text of at most `max` characters, trimmed; undefined when not sent; null when it is not such text. */
const text = (v: unknown, max: number): string | undefined | null => (v === undefined ? undefined : typeof v === 'string' && v.trim().length <= max ? v.trim() : null);

type Choice = { vpn: Settings['vpn'] } | { error: 'provider_required' | 'bad_request' };

/**
 * The choice the form sent, as it is stored: the four known fields only, each only when sent. Home does not hold the
 * list of offered providers and checks no name against it. A city goes only with a country that is not "nearest".
 */
export function chooseVpn(sent: Record<string, unknown>): Choice {
  const provider = sent.provider;
  if (provider !== 'nordvpn' && provider !== 'other' && provider !== 'none') return { error: 'provider_required' };
  const name = text(sent.otherProvider, 64);
  if (provider === 'other' && !name) return { error: 'provider_required' };
  const country = text(sent.serverCountries, 100);
  const city = text(sent.serverCity, 100);
  if (name === null || country === null || city === null) return { error: 'bad_request' };
  const vpn: Settings['vpn'] = { provider };
  if (name) vpn.otherProvider = name;
  if (country) vpn.serverCountries = country;
  if (city && country && country !== 'auto') vpn.serverCity = city;
  return { vpn };
}

/**
 * The country picker's place put into the stored choice; nothing else of it changes, so a page loaded long ago cannot
 * write back a provider it still shows. A city counts only in the country already stored: with a new country (or
 * "nearest") it is dropped, and a place without a city is "any city". Only a provider that takes a key has a place.
 */
export function placeInto(stored: Settings['vpn'], place: Record<string, unknown>): Choice {
  const country = text(place.serverCountries, 100);
  const city = text(place.serverCity, 100);
  if (!country || city === null) return { error: 'bad_request' };
  if (!keyForOf(stored)) return { error: 'provider_required' };
  const { serverCity: _old, ...rest } = stored;
  const vpn: Settings['vpn'] = { ...rest, serverCountries: country };
  if (city && country !== 'auto' && country === stored.serverCountries) vpn.serverCity = city;
  return { vpn };
}

/** What the VPN card needs, read in one step (no await): the VPN read, and the answer of POST /api/vpn/use. Never a key. */
export function vpnRead(d: { settings: SettingsStore; secrets: SecretsStore; state: StateStore; holds: () => string[] }) {
  const s = d.secrets.get();
  return {
    vpn: d.settings.get().vpn,
    hasKey: !!s.wireguardPrivateKey,
    hasPresharedKey: !!s.wireguardPresharedKey,
    hasNordToken: !!s.nordvpnToken,
    keyFor: whoseKey(d),
    tag: storedTag(d.state),
    held: d.holds(),
  };
}
