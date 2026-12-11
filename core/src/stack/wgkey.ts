/**
 * Reads a WireGuard key the owner typed or pasted into the VPN form. People paste the whole line of the
 * provider's file ("PresharedKey = …"), or the key with spaces or quotes around it: those come off. What is
 * left must be a WireGuard key (base64 of exactly 32 bytes), or the VPN engine refuses to start later with a
 * message nobody can act on. Returns the clean key, or null when it is not a key.
 */
export function readWgKey(text: string, field: 'PrivateKey' | 'PresharedKey'): string | null {
  const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/s, '$2').trim();
  const v = unquote(unquote(text).replace(new RegExp(`^${field}\\s*=`, 'i'), ''));
  // 43 base64 characters and one "=" is exactly 32 bytes.
  return /^[A-Za-z0-9+/]{43}=$/.test(v) ? v : null;
}
