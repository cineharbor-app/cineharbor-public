/**
 * The VPN providers offered under "Another provider" (the wizard's VPN step and the Settings VPN card).
 * The id is the VPN engine's name for the provider. A plain module, so the screens' plain tests can read it.
 * Only providers the engine reaches over WireGuard (CineHarbor connects no other way): Private Internet Access
 * and CyberGhost are OpenVPN only there, so they are not offered. Settings that still name one show the name.
 */
export const OTHER_PROVIDERS = [
  ['protonvpn', 'Proton VPN'],
  ['surfshark', 'Surfshark'],
  ['mullvad', 'Mullvad'],
  ['windscribe', 'Windscribe'],
  ['ivpn', 'IVPN'],
  ['airvpn', 'AirVPN'],
] as const;

/**
 * The provider the list shows as chosen: the stored one when it is offered, otherwise none. (A list whose value
 * is not among its options shows its first provider as chosen, which is not what is stored.)
 */
export function offeredProvider(id: string | undefined): string {
  return OTHER_PROVIDERS.some(([p]) => p === id) ? (id as string) : '';
}

/** Providers whose WireGuard servers also need the preshared key (the VPN engine refuses or cannot connect without it). */
const NEED_PRESHARED_KEY: readonly string[] = ['airvpn', 'windscribe'];

export function needsPresharedKey(id: string | undefined): boolean {
  return !!id && NEED_PRESHARED_KEY.includes(id);
}

/**
 * Whether an uploaded WireGuard file lacks the preshared key its provider needs. Judged by the provider the file
 * is for: a Proton VPN file switches the list to Proton (which needs none), whatever was chosen before; any other
 * file is for the provider chosen in the list.
 */
export function confLacksPresharedKey(chosen: string | undefined, conf: { proton: boolean; presharedKey: string | null }): boolean {
  return needsPresharedKey(conf.proton ? 'protonvpn' : chosen) && !conf.presharedKey;
}

/**
 * The key boxes of "Another provider" (the private key, and for AirVPN and Windscribe the preshared key). Core never
 * sends a stored key back, so the boxes start empty. `verified`: the "verified" label stands in for the button,
 * only while nothing is typed and every key the provider needs is stored. `canVerify`: the button is on, every box
 * the provider needs is filled (a private key and its preshared key are saved together). `missing`: the empty box
 * that says "fill in both", when a key is typed over stored ones and the other box is empty.
 */
export function keyBoxes(o: { needsPsk: boolean; hasKey: boolean; hasPsk: boolean; key: string; psk: string }) {
  const key = !!o.key.trim();
  const psk = o.needsPsk && !!o.psk.trim();
  const canVerify = key && (!o.needsPsk || psk);
  return {
    verified: o.hasKey && (!o.needsPsk || o.hasPsk) && !key && !psk,
    canVerify,
    missing: o.needsPsk && o.hasKey && (key || psk) && !canVerify ? (key ? ('psk' as const) : ('key' as const)) : null,
  };
}
