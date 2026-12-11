import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { infoHash } from '../src/engines/torrentinfo.ts';

test('infoHash: sha1 of the raw info dictionary, whatever comes before or after it', () => {
  const info = 'd5:filesld6:lengthi5e4:pathl5:a.mkveee4:name4:Show12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae';
  const file = Buffer.from(`d8:announce14:http://x/annce4:info${info}7:comment2:hie`, 'latin1');
  assert.equal(infoHash(file), createHash('sha1').update(Buffer.from(info, 'latin1')).digest('hex'));
  assert.throws(() => infoHash(Buffer.from('d8:announce3:abce')), /bad_torrent/);
});

test('infoHash: a damaged .torrent (a wrong length) is refused, it never loops for ever', () => {
  const info = 'd4:name24:Gamma.Complete.Series.mkv6:lengthi5ee';
  assert.throws(() => infoHash(Buffer.from(`d8:announce14:http://x/annce4:info${info}e`, 'latin1')), /bad_torrent/);
  assert.throws(() => infoHash(Buffer.from('d4:infod6:lengthi5', 'latin1')), /bad_torrent/);
});

test('infoHash: a .torrent damaged at its top level (a negative length) is refused at once, it never freezes Core', () => {
  // A loop that never ends would freeze the whole of Core with no crash to restart it, so it runs in a
  // child that is stopped after a few seconds.
  const damaged = ['d-3:' + 'x'.repeat(80), 'd4:infoi5', 'd1:ai5', 'd2:ab', 'd-0:'];
  const code = `import { infoHash } from ${JSON.stringify(new URL('../src/engines/torrentinfo.ts', import.meta.url).pathname)};
    for (const s of ${JSON.stringify(damaged)}) { try { infoHash(Buffer.from(s, 'latin1')); console.log('hashed'); } catch (e) { console.log(e.message); } }`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { timeout: 8000, encoding: 'utf8' });
  assert.equal(r.signal, null, 'the hash reader never came back');
  assert.deepEqual(r.stdout.trim().split('\n'), damaged.map(() => 'bad_torrent'));
});
