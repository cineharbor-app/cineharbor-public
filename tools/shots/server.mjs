// Serves the built UI (core/public) and hands every /api request to the mocks of the shot being taken.
// In process, on 127.0.0.1 and a free port, so nothing is left running when the command ends.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : undefined);
      } catch {
        resolve(text);
      }
    });
  });
}

/** A file of the build, or index.html for any other path (the app's own routes, like /settings). */
function staticFile(root, urlPath) {
  const file = path.resolve(root, '.' + decodeURIComponent(urlPath));
  // Never outside the build folder, whatever the path says.
  if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  return path.join(root, 'index.html');
}

/**
 * Starts the server. `getMocks()` returns the mocks of the shot now running (or null between shots).
 * Resolves to { url, close }.
 */
export async function startServer(root, getMocks) {
  root = path.resolve(root);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      const body = await readBody(req);
      const mocks = getMocks();
      const out = mocks
        ? await mocks.answer({ method: req.method, path: url.pathname, query: url.search.slice(1), body })
        : { status: 503, body: { error: 'between_shots' }, headers: {} };
      // A cut connection: fetch() in the page fails as it does when home cannot be reached.
      if (out.drop) return req.socket.destroy();
      // Still on its way: answered never (closing the server ends it).
      if (out.hang) return;
      // The page went away while a later answer was awaited (a reload): nobody to answer.
      if (req.socket.destroyed) return;
      res.writeHead(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...out.headers });
      return res.end(JSON.stringify(out.body));
    }
    const file = staticFile(root, url.pathname);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  // Pages keep connections open between polls: they must not keep the command alive at the end.
  server.keepAliveTimeout = 1000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
