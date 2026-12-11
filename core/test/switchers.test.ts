// HDMI switchers on the path to the screen (screen-path-1): the ATEN VS-series driver over a network-serial adapter,
// against a stand-in adapter on the loopback that answers as ATEN's manual says; and the manual driver.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { atenVsDriver, driverOf, manualDriver } from '../src/tv/switchers.ts';

const LO = [127, 0, 0, 1].join('.');
const servers: net.Server[] = [];
after(() => servers.forEach((s) => s.close()));
/** A stand-in adapter: what it got, and how it answers each command. */
async function adapter(answer: (cmd: string) => string | null) {
  const got: string[] = [];
  const s = net.createServer((c) => {
    c.on('error', () => {});
    let buf = '';
    c.on('data', (d) => {
      buf += d.toString('latin1');
      const at = buf.indexOf('\r');
      if (at < 0) return;
      const cmd = buf.slice(0, at);
      buf = buf.slice(at + 1);
      got.push(cmd);
      const a = answer(cmd);
      if (a !== null) c.write(a);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, LO, r));
  return { got, port: (s.address() as net.AddressInfo).port };
}

test('the ATEN switcher is told "sw i0N" with a carriage return, and "Command OK" is a switch', async () => {
  const a = await adapter((cmd) => `${cmd}\r\nCommand OK\r\n`);
  const d = atenVsDriver(LO, a.port);
  assert.equal(await d.switchTo(3, 3000), 'switched');
  assert.equal(await d.switchTo(8, 3000), 'switched');
  assert.deepEqual(a.got, ['sw i03', 'sw i08']);
});

test('the ATEN switcher saying "Command incorrect" is a refusal; a port it does not have is never sent', async () => {
  const a = await adapter(() => 'Command incorrect\r\n');
  const d = atenVsDriver(LO, a.port);
  assert.equal(await d.switchTo(2, 3000), 'refused');
  assert.equal(await d.switchTo(9, 3000), 'refused');
  assert.equal(await d.switchTo(0, 3000), 'refused');
  assert.deepEqual(a.got, ['sw i02']);
});

test('an adapter that never answers is given up on within the limit; one that cannot be reached is said so', async () => {
  // As the owner's switcher did through a straight serial cable (Nov 21): the command is taken and nothing comes back.
  const a = await adapter(() => null);
  const t0 = Date.now();
  assert.equal(await atenVsDriver(LO, a.port).switchTo(1, 300), 'no_answer');
  assert.ok(Date.now() - t0 < 1500);
  const closed = net.createServer();
  await new Promise<void>((r) => closed.listen(0, LO, r));
  const port = (closed.address() as net.AddressInfo).port;
  closed.close();
  assert.equal(await atenVsDriver(LO, port).switchTo(1, 1000), 'unreachable');
});

test('a switcher with no adapter is driven by hand: the step only says the port', async () => {
  assert.equal(await manualDriver.switchTo(4, 100), 'manual');
  assert.equal(driverOf({ id: 's1', name: 'Living room switcher', kind: 'aten_vs', ports: 8 }).kind, 'manual');
  assert.equal(driverOf({ id: 's1', name: 'Living room switcher', kind: 'aten_vs', ports: 8, host: LO, tcpPort: 4001 }).kind, 'aten_vs');
});

test("the ATEN switcher's port now is read from its answer to \"read\" (with or without its \"Command OK\" line); no answer or no port is \"could not tell\"", async () => {
  const a = await adapter(() => 'read Command OK\r\nInput: port 03\r\nOutput: ON\r\nMode: Default\r\n');
  assert.equal(await atenVsDriver(LO, a.port).port!(2000), 3);
  assert.deepEqual(a.got, ['read']);
  const b = await adapter(() => 'Input: port7\r\nOutput: ON\r\n');
  assert.equal(await atenVsDriver(LO, b.port).port!(2000), 7);
  const c = await adapter(() => 'Command incorrect\r\n');
  assert.equal(await atenVsDriver(LO, c.port).port!(400), null);
  const d = await adapter(() => null);
  assert.equal(await atenVsDriver(LO, d.port).port!(300), null);
  assert.equal(manualDriver.port, undefined, 'a switcher set by hand cannot be read');
});
