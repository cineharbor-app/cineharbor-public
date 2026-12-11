import type { Settings } from './api.ts';
import { keyBoxes, needsPresharedKey, offeredProvider } from './vpnproviders.ts';
import type { UseBody, VpnRead } from './vpnpicture.ts';

/**
 * The VPN form's draft (docs/STATE-MACHINES.md 13.3): the choice and what is typed in the boxes. Nothing of it goes
 * home until Apply (Settings) or Next (the wizard), and then all of it in one request. A plain module, so its plain
 * tests can read it (tools/shots/vpndraft.test.mjs).
 */
export interface Draft {
  vpn: Settings['vpn'];
  /** The tag of the read the draft was made from: every request of it says it was made `on` this tag, never on a newer one. */
  on: string | null;
  token: string;
  key: string;
  addresses: string;
  psk: string;
}

/** Proton VPN always gives this WireGuard address: filled in, and never counted as typed. */
const PROTON_ADDRESS = '10.2.0.2/32';
const proton = (vpn: Settings['vpn']) => vpn.provider === 'other' && vpn.otherProvider === 'protonvpn';

/** The draft as the form opens: the stored choice, the key boxes empty, and the tag of the read it is made from. */
export function draftOf(pic: VpnRead): Draft {
  return { vpn: choiceOf(pic.vpn), on: pic.tag, token: '', key: '', addresses: proton(pic.vpn) ? PROTON_ADDRESS : '', psk: '' };
}

/** The choice as home stores it: the four known fields, each only when it holds something; a city only with a country that is not "nearest". */
export function choiceOf(vpn: Settings['vpn']): Settings['vpn'] {
  const out: Settings['vpn'] = { provider: vpn.provider };
  if (vpn.otherProvider) out.otherProvider = vpn.otherProvider;
  if (vpn.serverCountries) out.serverCountries = vpn.serverCountries;
  if (vpn.serverCity && vpn.serverCountries && vpn.serverCountries !== 'auto') out.serverCity = vpn.serverCity;
  return out;
}

const same = (a: Settings['vpn'], b: Settings['vpn']) => JSON.stringify(choiceOf(a)) === JSON.stringify(choiceOf(b));

/** A card, a pick in the list or a Proton file: the country stays, the city goes (it belongs to the provider before). */
export function pickProvider(d: Draft, change: Partial<Settings['vpn']>): Draft {
  const vpn = { ...d.vpn, ...change };
  if (same(vpn, d.vpn)) return d;
  const { serverCity: _city, ...rest } = vpn;
  const next = { ...d, vpn: choiceOf(rest) };
  return proton(next.vpn) && !next.addresses ? { ...next, addresses: PROTON_ADDRESS } : next;
}

/** A key box of the draft provider holds text (the token; the private key; the preshared key where it is asked). */
export function holdsText(d: Draft): boolean {
  if (d.vpn.provider === 'nordvpn') return !!d.token.trim();
  if (d.vpn.provider === 'other') return !!d.key.trim() || (needsPresharedKey(d.vpn.otherProvider) && !!d.psk.trim());
  return false;
}

/** The request without its tags: the whole choice, and the draft provider's own boxes when a key box of it holds text. */
export function bodyContent(d: Draft): Omit<UseBody, 'tag' | 'on'> {
  const vpn = choiceOf(d.vpn);
  if (vpn.provider === 'nordvpn' && d.token.trim()) return { vpn, nordvpnToken: d.token.trim() };
  // The address and the preshared key belong to a private key: without one typed, the stored keys are kept.
  if (vpn.provider === 'other' && d.key.trim()) {
    const psk = needsPresharedKey(vpn.otherProvider) ? d.psk.trim() : '';
    return { vpn, wireguardPrivateKey: d.key.trim(), ...(d.addresses.trim() ? { wireguardAddresses: d.addresses.trim() } : {}), ...(psk ? { wireguardPresharedKey: psk } : {}) };
  }
  return { vpn };
}

/** The key stored is this provider's own (home's `keyFor`), with every key the provider needs. */
export function kept(pic: VpnRead, vpn: Settings['vpn']): boolean {
  const owner = vpn.provider === 'nordvpn' ? 'nordvpn' : vpn.provider === 'other' && vpn.otherProvider ? `other:${vpn.otherProvider}` : null;
  if (!owner || pic.keyFor !== owner || !pic.hasKey) return false;
  return !(vpn.provider === 'other' && needsPresharedKey(vpn.otherProvider) && !pic.hasPresharedKey);
}

/** The boxes' rules (`keyBoxes`) with "stored" meaning stored for the draft's own provider. */
export function boxesOf(d: Draft, pic: VpnRead) {
  const has = kept(pic, d.vpn);
  return keyBoxes({ needsPsk: d.vpn.provider === 'other' && needsPresharedKey(d.vpn.otherProvider), hasKey: has, hasPsk: has, key: d.key, psk: d.psk });
}

/** "Verified" stands: the provider's own keys are stored and no key box of it holds text. */
export function verified(d: Draft, pic: VpnRead): boolean {
  return kept(pic, d.vpn) && !holdsText(d);
}

/** Apply (Settings) or Next (the wizard) may send this draft. */
export function ready(d: Draft, pic: VpnRead, ack: boolean): boolean {
  const { provider, otherProvider } = d.vpn;
  if (provider === 'none') return ack;
  if (provider === 'nordvpn') return !!d.token.trim() || kept(pic, d.vpn);
  if (provider !== 'other' || !offeredProvider(otherProvider)) return false;
  return holdsText(d) ? boxesOf(d, pic).canVerify : kept(pic, d.vpn);
}

/** The draft is not what is stored: its choice differs, or a key box of its provider holds text. */
export function changed(d: Draft, pic: VpnRead): boolean {
  return !same(d.vpn, pic.vpn) || holdsText(d);
}
