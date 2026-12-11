#!/usr/bin/env node
// Creates the signed update manifest for a release package.
//   UPDATE_SIGNING_KEY="<PKCS8 PEM>" node scripts/sign-manifest.mjs <version> <tarball> <url> [notes]
import crypto from 'node:crypto';
import fs from 'node:fs';

const [version, tarball, url, notes = ''] = process.argv.slice(2);
const pem = process.env.UPDATE_SIGNING_KEY;
if (!version || !tarball || !url || !pem) {
  console.error('usage: UPDATE_SIGNING_KEY=... sign-manifest.mjs <version> <tarball> <url> [notes]');
  process.exit(1);
}
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
// Must match signedMessage() in core/src/updater/updater.ts.
const signature = crypto.sign(null, Buffer.from(`cineharbor:${version}:${sha256}`), crypto.createPrivateKey(pem)).toString('base64');
const changelog = JSON.parse(fs.readFileSync(new URL('../changelog.json', import.meta.url), 'utf8'));
const entry = changelog.find((e) => e.version === version);
const changes = entry ? { he: entry.he, en: entry.en } : undefined;
const manifest = { version, notes: entry?.en.join(' · ') || notes, changes, date: new Date().toISOString(), 'darwin-arm64': { url, sha256, signature } };
process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
