// Run by imdbimport.test.ts in its own process, so that a crash shows as an exit code there: imports
// ratings from a local server that cuts the connection halfway through the file. Prints one JSON line.
import http from 'node:http';
import zlib from 'node:zlib';
import { openDb } from '../src/db.ts';
import { importImdbRatings, imdbRating } from '../src/discovery/imdb.ts';

let tsv = 'tconst\taverageRating\tnumVotes\n';
for (let i = 0; i < 200_000; i++) tsv += `tt${String(i).padStart(7, '0')}\t${(i % 100) / 10}\t${i}\n`;
const gz = zlib.gzipSync(tsv);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(gz.length) });
  res.write(gz.subarray(0, Math.floor(gz.length / 2)));
  setTimeout(() => res.socket?.destroy(), 300); // the router or the Wi-Fi drops mid-body
});
server.listen(0, '127.0.0.1', async () => {
  const port = (server.address() as { port: number }).port;
  const db = openDb(':memory:');
  const done = (o: Record<string, unknown>) => {
    console.log(JSON.stringify({ ...o, inTransaction: db.isTransaction, firstRow: imdbRating(db, 'tt0000001') }));
    server.closeAllConnections();
    server.close();
    process.exit(0);
  };
  const t = setTimeout(() => done({ event: 'hang' }), 5000);
  try {
    const n = await importImdbRatings(db, `http://127.0.0.1:${port}/r.tsv.gz`);
    clearTimeout(t);
    done({ event: 'resolved', n });
  } catch (err) {
    clearTimeout(t);
    done({ event: 'rejected', err: String(err) });
  }
});
