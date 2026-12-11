import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServiceInteractive, serviceTypeInFile } from '../src/system/servicefile.ts';

/** The file exactly as the installer wrote it up to 0.9.227. */
const OLD = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>app.cineharbor.core</string>
  <key>ProgramArguments</key>
  <array><string>/Users/someone/Library/Application Support/CineHarbor/app/current/bin/cineharbor</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>/Users/someone/Library/Logs/CineHarbor/core.log</string>
  <key>StandardErrorPath</key><string>/Users/someone/Library/Logs/CineHarbor/core.log</string>
</dict>
</plist>
`;

const fileWith = (text: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-service-'));
  const file = path.join(dir, 'app.cineharbor.core.plist');
  fs.writeFileSync(file, text);
  return { dir, file };
};
const whole = () => true;

test('an installation registered as a background job: the service file is changed to Interactive, and nothing else in it', () => {
  const { dir, file } = fileWith(OLD);
  assert.equal(makeServiceInteractive(file, whole), 'changed');
  const now = fs.readFileSync(file, 'utf8');
  assert.equal(now, OLD.replace('<string>Background</string>', '<string>Interactive</string>'));
  assert.equal(serviceTypeInFile(now), 'Interactive');
  assert.deepEqual(fs.readdirSync(dir), ['app.cineharbor.core.plist'], 'no draft is left beside it');
  // The next start finds nothing to do.
  assert.equal(makeServiceInteractive(file, whole), 'unchanged');
  assert.equal(fs.readFileSync(file, 'utf8'), now);
});

test('the installer itself writes the type that the service file is changed to', () => {
  const sh = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'scripts', 'install.sh'), 'utf8');
  assert.equal(serviceTypeInFile(sh), 'Interactive');
});

test('a service file with no type, with another type, or no file at all is left alone', () => {
  const none = fileWith(OLD.replace('  <key>ProcessType</key><string>Background</string>\n', ''));
  assert.equal(makeServiceInteractive(none.file, whole), 'unchanged');
  assert.equal(serviceTypeInFile(fs.readFileSync(none.file, 'utf8')), 'not set (standard)');
  const other = fileWith(OLD.replace('Background', 'Adaptive'));
  assert.equal(makeServiceInteractive(other.file, whole), 'unchanged');
  assert.equal(fs.readFileSync(other.file, 'utf8'), OLD.replace('Background', 'Adaptive'));
  assert.equal(makeServiceInteractive(path.join(none.dir, 'not-there.plist'), whole), 'unchanged');
});

test('the type written on two lines (as macOS rewrites the file) is changed too', () => {
  const text = OLD.replace('<key>ProcessType</key><string>Background</string>', '<key>ProcessType</key>\n\t<string>Background</string>');
  const { file } = fileWith(text);
  assert.equal(makeServiceInteractive(file, whole), 'changed');
  assert.equal(serviceTypeInFile(fs.readFileSync(file, 'utf8')), 'Interactive');
});

test('a draft that macOS does not accept as a whole file, or a file that is not a whole service file, is never moved into place', () => {
  const a = fileWith(OLD);
  assert.equal(makeServiceInteractive(a.file, () => false), 'refused');
  assert.equal(fs.readFileSync(a.file, 'utf8'), OLD, 'the service file is as it was');
  assert.deepEqual(fs.readdirSync(a.dir), ['app.cineharbor.core.plist'], 'the draft is removed');
  // Cut off in the middle: no closing tag.
  const cut = OLD.slice(0, OLD.indexOf('<key>StandardOutPath'));
  const b = fileWith(cut);
  assert.equal(makeServiceInteractive(b.file, whole), 'refused');
  assert.equal(fs.readFileSync(b.file, 'utf8'), cut);
  // Where macOS's own check cannot be run (not a Mac), nothing is changed either.
  if (process.platform !== 'darwin') {
    const c = fileWith(OLD);
    assert.equal(makeServiceInteractive(c.file), 'refused');
    assert.equal(fs.readFileSync(c.file, 'utf8'), OLD);
  }
});

test('a draft left behind with loose permissions never becomes the service file: the new file is written afresh, and others cannot write to it', () => {
  const { dir, file } = fileWith(OLD);
  fs.chmodSync(file, 0o666); // a service file that had become writable by others
  fs.writeFileSync(`${file}.new`, 'left over', { mode: 0o666 });
  fs.chmodSync(`${file}.new`, 0o666);
  assert.equal(makeServiceInteractive(file, whole), 'changed');
  assert.equal(serviceTypeInFile(fs.readFileSync(file, 'utf8')), 'Interactive');
  assert.equal(fs.statSync(file).mode & 0o022, 0, 'launchd skips a service file that the group or others may write to');
  assert.deepEqual(fs.readdirSync(dir), ['app.cineharbor.core.plist']);
});

test("a service file in macOS's binary form is not edited as text, and is not reported as having no type", () => {
  const binary = `bplist00${OLD}`;
  const { file } = fileWith(binary);
  assert.equal(makeServiceInteractive(file, whole), 'refused');
  assert.equal(fs.readFileSync(file, 'utf8'), binary);
  assert.match(serviceTypeInFile(binary), /binary/);
  // One that does not say Background has nothing to change, and no warning to give.
  assert.equal(makeServiceInteractive(fileWith(binary.replace('Background', 'Interactive')).file, whole), 'unchanged');
});
