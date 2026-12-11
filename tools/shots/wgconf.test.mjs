// Reading a provider's WireGuard .conf file (web/src/wgconf.ts), as the VPN form does when one is uploaded.
// Every key here is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWgConf } from '../../web/src/wgconf.ts';

const PRIVATE = `${'A'.repeat(43)}=`;
const PRESHARED = `${'B'.repeat(43)}=`;
const PUBLIC = `${'C'.repeat(43)}=`;

// The shape AirVPN's config generator gives (an IPv4 and an IPv6 address, the preshared key in [Peer]).
const airvpn = `[Interface]
Address = 10.99.99.99/32, fd7d:76ee:e68f:a993::1/128
PrivateKey = ${PRIVATE}
MTU = 1320
DNS = 10.128.0.1

[Peer]
PublicKey = ${PUBLIC}
PresharedKey = ${PRESHARED}
Endpoint = 198.51.100.7:1637
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 15
`;

test("an uploaded file's preshared key is read with the private key and the address", () => {
  const c = parseWgConf(airvpn);
  assert.equal(c.privateKey, PRIVATE);
  assert.equal(c.presharedKey, PRESHARED);
  assert.equal(c.address, '10.99.99.99/32');
});

test('the preshared key is read whatever the spaces and the case of its name, and keeps the = of its base64', () => {
  assert.equal(parseWgConf(`[Peer]\n  presharedkey=${PRESHARED}  \n`).presharedKey, PRESHARED);
  assert.equal(parseWgConf(`[Peer]\nPRESHAREDKEY\t =\t${PRESHARED}\r\n`).presharedKey, PRESHARED);
  const two = `${'D'.repeat(42)}==`;
  assert.equal(parseWgConf(`PresharedKey = ${two}`).presharedKey, two);
});

test('a file without a preshared key has none, and no other key is taken for it', () => {
  const c = parseWgConf(airvpn.replace(/^PresharedKey.*\n/m, ''));
  assert.equal(c.presharedKey, null);
  assert.equal(c.privateKey, PRIVATE);
});

test('an empty line in the file never takes the next line as its value (LF and CRLF)', () => {
  for (const nl of ['\n', '\r\n']) {
    const c = parseWgConf(['[Interface]', 'PrivateKey =', 'Address =', `PublicKey = ${PUBLIC}`, '', '[Peer]', 'PresharedKey =  ', `PublicKey = ${PUBLIC}`, ''].join(nl));
    assert.equal(c.presharedKey, null, JSON.stringify(nl));
    assert.equal(c.privateKey, null, JSON.stringify(nl));
    assert.equal(c.address, null, JSON.stringify(nl));
  }
  // An AirVPN file whose PresharedKey line is empty has no preshared key: the form then asks for one.
  const c = parseWgConf(airvpn.replace(`PresharedKey = ${PRESHARED}`, 'PresharedKey ='));
  assert.equal(c.presharedKey, null);
  assert.equal(c.privateKey, PRIVATE);
});

test('a value is still read with CRLF, spaces or tabs around it, any case, and a commented-out line is not read', () => {
  assert.equal(parseWgConf(`[Peer]\r\npresharedkey   =   ${PRESHARED}  \r\n`).presharedKey, PRESHARED);
  assert.equal(parseWgConf(`[Interface]\r\nPrivateKey=${PRIVATE}\r\nAddress = 10.2.0.2/32\r\n`).privateKey, PRIVATE);
  assert.equal(parseWgConf(`[Interface]\r\nAddress\t=\t10.2.0.2/32 \r\n`).address, '10.2.0.2/32');
  assert.equal(parseWgConf(`# PresharedKey = ${PRESHARED}\n`).presharedKey, null);
});
