/**
 * Up, down or not known, from what the VPN's container and the download program said (1 December 2026: Home said
 * "VPN disconnected — downloads stopped" while the downloads ran at 15 MB/s). `health`: docker's word on the
 * container, '' when docker did not answer (that says nothing: rule 6). `exit`: the address lookup from inside the
 * tunnel worked. `downloading`: the download program moves data now (it reaches the internet only through the VPN),
 * null when it could not be asked.
 */
export function vpnVerdict(o: { health: string; exit: boolean; downloading: boolean | null }): 'up' | 'down' | 'unknown' {
  if (!o.health) return 'unknown';
  if (o.health !== 'exited' && o.health !== 'unhealthy') return 'up';
  return o.exit || o.downloading === true ? 'up' : 'down';
}
