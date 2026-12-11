/**
 * The one control connection Core keeps to a paired LG TV (tv/remote.ts `lgShared`), shared by the TV's remote, the
 * mini player's volume and the power: two callers at the same moment share one opening, and none is left unclosed.
 * Against a real WebSocket server standing in for the TV.
 */
import './nodocker.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { lgDrop, lgShared } from '../src/tv/remote.ts';

const net = `127.${1 + ((process.pid >> 8) % 254)}.${process.pid & 255}`;
const TV = `${net}.12`;
let opened = 0;
const server = new WebSocketServer({ host: TV, port: 3000 });
server.on('connection', (ws) => {
  opened++;
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    // The TV takes a moment to say it is registered: two callers in that moment both wait on the opening.
    if (m.type === 'register') return void setTimeout(() => ws.send(JSON.stringify({ type: 'registered', id: m.id, payload: { 'client-key': 'made-up-key' } })), 150);
    ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true } }));
  });
});
after(() => {
  for (const c of server.clients) c.terminate();
  server.close();
});
const REC = { id: 'uuid:lg-den-shared', ip: TV, clientKey: 'made-up-key' };

test('two callers at the same moment share one connection to the LG TV, and none is left unclosed', async () => {
  const [a, b] = await Promise.all([lgShared(REC as never), lgShared(REC as never)]);
  assert.equal(a, b, 'one connection for both');
  assert.equal(opened, 1, 'the TV saw one connection');
  assert.equal(server.clients.size, 1);
  // A third caller after the opening uses it too.
  assert.equal(await lgShared(REC as never), a);
  assert.equal(opened, 1);
  lgDrop(REC.id);
  for (const t0 = Date.now(); server.clients.size > 0; ) {
    if (Date.now() - t0 > 3000) assert.fail(`still open: ${server.clients.size}`);
    await new Promise((r) => setTimeout(r, 10));
  }
});
