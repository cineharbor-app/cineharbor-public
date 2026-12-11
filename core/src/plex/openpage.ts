/**
 * "Watch in Plex" from Telegram. Telegram buttons only accept http(s) and tg:// links, so the button
 * opens this page on the home address, and the page sends the phone to the Plex app:
 *  - Android: the intent:// link (opens the app, or Plex Web if the app is missing);
 *  - iPhone / iPad / Mac: the plex:// link, with Plex Web as a fallback after a moment.
 * Only links of those three kinds are accepted, so the page cannot be used to send people elsewhere.
 */

export interface PlexLinks {
  app?: string;
  android?: string;
  web?: string;
}

const isApp = (u: string) => u.startsWith('plex://') && u.length < 1000;
const isIntent = (u: string) => u.startsWith('intent://') && u.includes('package=com.plexapp.android') && u.length < 1500;
const isWeb = (u: string) => u.startsWith('https://app.plex.tv/') && u.length < 1000;

/** The button address: this page, with the three links as query parameters. */
export function plexOpenUrl(base: string, links: PlexLinks): string {
  const q = new URLSearchParams();
  if (links.app) q.set('a', links.app);
  if (links.android) q.set('i', links.android);
  if (links.web) q.set('w', links.web);
  return `${base.replace(/\/+$/, '')}/open/plex?${q.toString()}`;
}

/** The HTML page for the query, or null when the links are not the expected kinds. */
export function plexOpenPage(query: Record<string, unknown>): string | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const a = str(query.a);
  const i = str(query.i);
  const w = str(query.w);
  if ((a && !isApp(a)) || (i && !isIntent(i)) || (w && !isWeb(w))) return null;
  if (!a && !i && !w) return null;
  const data = JSON.stringify({ a, i, w }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Plex</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0f19;color:#e5e7eb;font-family:system-ui,sans-serif;text-align:center;padding:16px}a{color:#f5b301;font-size:18px}</style>
</head><body><div><p>פותח את Plex…</p><p><a id="w" href="${w.replace(/"/g, '&quot;')}">פתח ב-Plex בדפדפן</a></p></div>
<script>
(function(){
  var L = ${data};
  var ua = navigator.userAgent;
  var android = /Android/.test(ua);
  var apple = /iPhone|iPad|iPod|Macintosh/.test(ua);
  if (android && L.i) { location.replace(L.i); return; }
  if (apple && L.a) {
    location.href = L.a;
    if (L.w) setTimeout(function(){ if (!document.hidden) location.replace(L.w); }, 1500);
    return;
  }
  if (L.w) location.replace(L.w);
})();
</script></body></html>`;
}
