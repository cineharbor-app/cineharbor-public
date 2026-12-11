/** Reads a WireGuard .conf file (as Proton VPN and others generate it). Runs in the browser only. */
export interface WgConf {
  privateKey: string | null;
  /** The [Peer]'s PresharedKey: some providers (AirVPN, Windscribe) need it besides the private key. */
  presharedKey: string | null;
  address: string | null;
  /** Proton VPN marks its files with NAT-PMP / its 10.2.0.x DNS. */
  proton: boolean;
  /** "on" / "off" from Proton's header comment, null when not stated. */
  portForwarding: boolean | null;
  /** Server country (English name, e.g. "Switzerland") from Proton's "# CH#12" peer comment. */
  country: string | null;
}

export function parseWgConf(text: string): WgConf {
  // Spaces and tabs only: a \s here would cross the end of an empty line ("PresharedKey =") and take the next line.
  const get = (k: string) => text.match(new RegExp(`^[ \\t]*${k}[ \\t]*=[ \\t]*(\\S.*?)[ \\t]*\\r?$`, 'mi'))?.[1] ?? null;
  const address = get('Address')?.split(',').map((a) => a.trim()).find((a) => /^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(a)) ?? null;
  const pf = text.match(/^#\s*NAT-PMP[^=]*=\s*(on|off)/im)?.[1];
  const code = text.match(/^\[Peer\][\s\S]*?^#\s*([A-Z]{2})(?:-[A-Z]{2})?#\d+/m)?.[1] ?? null;
  let country: string | null = null;
  if (code) {
    try {
      country = new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? null;
    } catch {
      country = null;
    }
  }
  return {
    privateKey: get('PrivateKey'),
    presharedKey: get('PresharedKey'),
    address: address && !address.includes('/') ? `${address}/32` : address,
    proton: /NAT-PMP|protonvpn/i.test(text) || get('DNS') === '10.2.0.1',
    portForwarding: pf ? pf.toLowerCase() === 'on' : null,
    country,
  };
}
