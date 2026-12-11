/**
 * qBittorrent's time left (`eta`, seconds) as the shows and movies engines write theirs (a .NET time span: "hh:mm:ss",
 * and "d.hh:mm:ss" past a day), so Home reads one form from every source (web/src/timeleft.ts puts it in words). The
 * clock alone dropped whole days (Dec 10: a pack weeks away read "00:39:01 left"). Nothing for 100 days and more:
 * qBittorrent's 8640000 means "never".
 */
export function etaSpan(eta: number | null | undefined): string | null {
  if (!eta || !Number.isFinite(eta) || eta <= 0 || eta >= 8_640_000) return null;
  const s = Math.floor(eta);
  const days = Math.floor(s / 86_400);
  const two = (n: number) => String(n).padStart(2, '0');
  const clock = `${two(Math.floor((s % 86_400) / 3600))}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
  return days ? `${days}.${clock}` : clock;
}
