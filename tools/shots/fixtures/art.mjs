// Posters and stills as tiny inline SVG data URLs: the page shows a picture without any image server,
// and each title keeps its own colour from shot to shot.

function hue(text) {
  let h = 7;
  for (const c of text) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return h % 360;
}

function svgUrl(text, width, height) {
  const a = hue(text);
  const letters = text.replace(/[^A-Za-z֐-׿ ]/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${a},55%,45%)"/><stop offset="1" stop-color="hsl(${(a + 60) % 360},60%,15%)"/></linearGradient></defs>` +
    `<rect width="100%" height="100%" fill="url(#g)"/>` +
    `<text x="50%" y="55%" font-family="sans-serif" font-size="${Math.round(height / 5)}" font-weight="700" text-anchor="middle" fill="rgba(255,255,255,.85)">${letters}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export const poster = (title) => svgUrl(title, 200, 300);
export const backdrop = (title) => svgUrl(title, 640, 360);
export const still = (title) => svgUrl(title, 320, 180);
