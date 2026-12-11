import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { adminCommand, appleScriptFor, leaveMarker, mac, markNow, markerSince, MARKER, MDUTIL, STAT, parseMdutil, reportLine, stopIndexingWithPassword, type IndexingState } from '../src/system/spotlight.ts';

const real = { ...mac };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spotlight-'));

test('mdutil status', () => {
  assert.equal(parseMdutil('/Volumes/Library:\n\tIndexing enabled. \n'), 'on');
  assert.equal(parseMdutil('/Volumes/Library:\n\tIndexing and searching disabled.\n'), 'off');
  assert.equal(parseMdutil('/Volumes/X:\n\tIndexing disabled.\n'), 'off');
  assert.equal(parseMdutil('Error: unknown'), 'unknown');
});

// ── The administrator's script, letter for letter ──

const HEAD =
  `n=$(printf '\\nx'); n=\${n%x}; b=$(printf '\\t'); ` +
  `t() { l="$1"; shift; o=$("$@" 2>&1); r=$?; printf '%s: %s [exit %s]\\n' "$l" "$o" "$r"; [ "$r" -eq 0 ] || return 1; case "$o" in Error*|"$b"Error*|*"$n"Error*|*"$n$b"Error*) return 1;; esac; return 0; }; ` +
  `e() { cd "$1" && /usr/bin/mdutil -i off .; }; ` +
  `m() { a=$(/usr/bin/stat -f %d "$1" 2>/dev/null) && v=$(/usr/bin/stat -f %d /Volumes 2>/dev/null) && [ -n "$a" ] && [ -n "$v" ] && [ "$a" != "$v" ]; }; `;
const TAIL = `; true`;
/** One disk's part of the script, from its path as the shell must get it (already in single quotes). */
const part = (p: string, data: string, device?: string) =>
  `{ if m ${p}; then t A /usr/bin/mdutil -i off -d ${p} || t B /usr/bin/mdutil -i off ${data} || t C /usr/bin/mdutil -i off ${p}${device ? ` || t D /usr/bin/mdutil -i off '${device}'` : ''} || t E e ${p} || { t ls /bin/ls -ldn ${p}; t id /usr/bin/id -u; }; t S /usr/bin/mdutil -s ${p}; else printf '%s gone: not mounted\\n' ${p}; fi; } 2>&1 || true`;

test('the administrator\'s script for a disk with a space in its name: every path in single quotes, the disk asked for first, the five ways in order, then what the shell sees, the status last', () => {
  assert.equal(
    adminCommand([{ mount: '/Volumes/Library 2', device: '/dev/disk5s2' }]),
    HEAD +
      `{ if m '/Volumes/Library 2'; then t A /usr/bin/mdutil -i off -d '/Volumes/Library 2' || t B /usr/bin/mdutil -i off '/System/Volumes/Data/Volumes/Library 2' || t C /usr/bin/mdutil -i off '/Volumes/Library 2' || t D /usr/bin/mdutil -i off '/dev/disk5s2' || t E e '/Volumes/Library 2' || { t ls /bin/ls -ldn '/Volumes/Library 2'; t id /usr/bin/id -u; }; t S /usr/bin/mdutil -s '/Volumes/Library 2'; else printf '%s gone: not mounted\\n' '/Volumes/Library 2'; fi; } 2>&1 || true` +
      TAIL,
  );
});

test('the administrator\'s script for a disk with an apostrophe in its name, next to a plain one: each disk its own part', () => {
  assert.equal(
    adminCommand([{ mount: '/Volumes/Library Disk', device: '/dev/disk4s1' }, { mount: "/Volumes/Spare's SSD", device: '/dev/disk6s1' }]),
    HEAD + part(`'/Volumes/Library Disk'`, `'/System/Volumes/Data/Volumes/Library Disk'`, '/dev/disk4s1') + '; ' + part(`'/Volumes/Spare'\\''s SSD'`, `'/System/Volumes/Data/Volumes/Spare'\\''s SSD'`, '/dev/disk6s1') + TAIL,
  );
});

const QUOTED = '/Volumes/Spare "SSD" \\ 2'; // Spare "SSD" \ 2

test('the administrator\'s script for a disk with a double quote and a backslash in its name: both stay as they are inside the single quotes', () => {
  assert.equal(adminCommand([{ mount: QUOTED }]), HEAD + part(`'/Volumes/Spare "SSD" \\ 2'`, `'/System/Volumes/Data/Volumes/Spare "SSD" \\ 2'`) + TAIL);
});

test('a device node that is not in the shape the Mac gives is left out of the script (way D is skipped)', () => {
  for (const device of ['disk5s2', '/dev/disk5s2; reboot', "/dev/disk5'", '/dev/rdisk5', '', undefined]) {
    const c = adminCommand([{ mount: '/Volumes/Library 2', device }]);
    assert.ok(!c.includes('t D '), String(device));
    assert.equal(c, HEAD + part(`'/Volumes/Library 2'`, `'/System/Volumes/Data/Volumes/Library 2'`) + TAIL);
  }
});

test('what runs as administrator: mdutil, stat, ls and id and nothing else; no login name is asked for; no file is named anywhere, least of all under /tmp', () => {
  const c = adminCommand([{ mount: '/Volumes/Library 2', device: '/dev/disk5s2' }, { mount: "/Volumes/Spare's SSD" }]);
  // Every program is called by its whole path; the names of the disks aside, these are all the paths there are.
  const programs = new Set(c.replace(/'\/(Volumes|System|dev)\/[^']*'(\\''[^']*')*/g, '').match(/\/[\w/]+/g));
  assert.deepEqual([...programs].sort(), ['/Volumes', '/bin/ls', '/dev/null', '/usr/bin/id', '/usr/bin/mdutil', '/usr/bin/stat']);
  // Numbers only: the owner of the disk's top folder and the shell's user are never printed by name.
  assert.ok(c.includes('/bin/ls -ldn ') && c.includes('/usr/bin/id -u;') && !/ls -ld |id -un/.test(c));
  // Nothing is written: the only redirections join a tool's errors to its answer, or drop stat's.
  assert.ok(!c.includes('/tmp') && !c.includes('chmod'));
  assert.deepEqual([...new Set(c.match(/\d?>+\s*[^\s);]+/g))].sort(), ['2>&1', '2>/dev/null']);
});

/** An AppleScript text in double quotes, read back as AppleScript reads it. */
function readAppleScriptText(script: string): string {
  const start = script.indexOf('"') + 1;
  let out = '';
  for (let i = start; i < script.length; i++) {
    const c = script[i];
    if (c === '\\') out += script[++i];
    else if (c === '"') return out;
    else out += c;
  }
  throw new Error('the text never ends');
}

test('inside the AppleScript text the script is whole: read back as AppleScript reads it, it is the very same script, for every kind of name', () => {
  for (const mount of ['/Volumes/Library 2', "/Volumes/Spare's SSD", QUOTED, '/Volumes/a\\"b', '/Volumes/ends with \\']) {
    const cmd = adminCommand([{ mount, device: '/dev/disk5s2' }]);
    const script = appleScriptFor(cmd);
    assert.equal(readAppleScriptText(script), cmd, mount);
    // What follows the text is only the prompt: the name closed nothing early.
    assert.ok(script.startsWith('do shell script "') && script.endsWith('" with administrator privileges with prompt "CineHarbor wants to stop macOS indexing (Spotlight) on your library disks, so copying and downloads are not slowed down."'));
    assert.equal(script.slice(script.indexOf('"') + 1).split(/(?<!\\)(?:\\\\)*"/).length, 4, 'two texts, no more');
  }
  // Letter for letter, the name with a double quote and a backslash.
  assert.ok(appleScriptFor(adminCommand([{ mount: QUOTED }])).includes(`t C /usr/bin/mdutil -i off '/Volumes/Spare \\"SSD\\" \\\\ 2' || t E e '/Volumes/Spare \\"SSD\\" \\\\ 2'`));
  assert.ok(appleScriptFor(adminCommand([{ mount: QUOTED }])).includes(`printf '%s: %s [exit %s]\\\\n' \\"$l\\" \\"$o\\" \\"$r\\"`));
});

// ── The script, really run by /bin/sh, with stand-ins for mdutil and stat ──

/** Every file and folder under a folder, as text. */
const listing = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => `${path.join(e.parentPath, e.name)}${e.isDirectory() ? '/' : ''}`).sort();

/**
 * Runs the administrator's script with /bin/sh, in an empty folder of its own. `rule` is the body of the stand-in
 * for mdutil (a shell `case` on its arguments, joined by spaces); every call's arguments are written down, one per
 * line, "--" between calls. The stand-in for stat says 1 for /Volumes and 2 for a disk that is there; `gone` names
 * the disks that are not (their folder has /Volumes' own number, as a folder left in a disk's place has).
 * What the script printed is what Core would get; `made` lists whatever the run created (nothing, ever).
 */
function runScript(names: string[], rule: string, devices: (string | undefined)[] = [], shell: string[] = ['/bin/sh'], gone: string[] = [], statRule = '') {
  const dir = tmp();
  const mounts = names.map((n) => path.join(dir, 'disks', n));
  for (const m of mounts) fs.mkdirSync(m, { recursive: true });
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'spotlight-tools-'));
  const tool = path.join(tools, 'mdutil-stand-in');
  const stat = path.join(tools, 'stat-stand-in');
  const calls = path.join(tools, 'calls');
  fs.writeFileSync(tool, `#!/bin/sh\n{ printf '%s\\n' "$@"; echo --; } >> '${calls}'\ncase "$*" in\n${rule}\nesac\n`, { mode: 0o755 });
  fs.writeFileSync(stat, `#!/bin/sh\n[ "$1 $2" = "-f %d" ] || exit 64\ncase "$3" in\n${statRule}\n/Volumes) echo 1;;\n${gone.map((g) => `*/'${g}') echo 1;;\n`).join('')}*) echo 2;;\nesac\n`, { mode: 0o755 });
  const cmd = adminCommand(mounts.map((mount, i) => ({ mount, device: devices[i] }))).split(MDUTIL).join(`'${tool}'`).split(STAT).join(`'${stat}'`);
  const before = listing(dir);
  let code = 0;
  let said = '';
  try {
    said = execFileSync(shell[0], [...shell.slice(1), '-c', cmd], { stdio: 'pipe', cwd: work }).toString();
  } catch (err) {
    code = (err as { status?: number }).status ?? -1;
  }
  const made = listing(dir).filter((f) => !before.includes(f));
  const asked = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('--\n').filter(Boolean).map((c) => c.trimEnd().split('\n')) : [];
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(tools, { recursive: true, force: true });
  return { code, said, asked, mounts, made };
}
const labels = (said: string) => said.split('\n').map((l) => /^(A|B|C|D|E|S|ls|id): /.exec(l)?.[1] ?? (/ gone: not mounted$/.test(l) ? 'gone' : undefined)).filter(Boolean);

test('run for real: when every way fails on the first disk, all five are tried in order, then ls and id, then the status; the next disk is still done and the script ends well', () => {
  // Everything about the first disk fails; the second disk's first way works.
  const r = runScript(['Library 2', 'Spare SSD'], `*'Library 2'*|*disk5s2*) echo "Error: could not resolve path"; exit 1;;\n-i\\ off\\ .) case "$PWD" in *'Library 2') echo "Error: no"; exit 1;; esac;;\n*) echo "Indexing and searching disabled.";;`, ['/dev/disk5s2', '/dev/disk6s1']);
  assert.equal(r.code, 0);
  assert.deepEqual(labels(r.said), ['A', 'B', 'C', 'D', 'E', 'ls', 'id', 'S', 'A', 'S']);
  assert.deepEqual(r.asked.slice(0, 6), [
    ['-i', 'off', '-d', r.mounts[0]],
    ['-i', 'off', r.mounts[0]],
    ['-i', 'off', r.mounts[0]],
    ['-i', 'off', '/dev/disk5s2'],
    ['-i', 'off', '.'],
    ['-s', r.mounts[0]],
  ]);
  assert.deepEqual(r.asked.slice(6), [['-i', 'off', '-d', r.mounts[1]], ['-s', r.mounts[1]]]);
  assert.match(r.said, /^A: Error: could not resolve path \[exit 1\]$/m);
});

test('run for real: what the administrator\'s shell sees of the folder and who it is are numbers only, never a login name', () => {
  const r = runScript(['Library 2'], `*) echo "Error: no"; exit 1;;`);
  const ls = /^ls: (.*) \[exit 0\]$/m.exec(r.said)?.[1] ?? '';
  // "drwxr-xr-x 2 0 0 4096 … /…/Library 2": the owner and the group as numbers.
  assert.match(ls, /^d\S+\s+\d+\s+\d+\s+\d+\s+\d+ .*Library 2$/);
  assert.match(r.said, /^id: \d+ \[exit 0\]$/m);
  assert.ok(!r.said.includes(os.userInfo().username) || /^\d+$/.test(os.userInfo().username));
});

test('run for real: the script writes no file anywhere; everything it has to say is what it prints', () => {
  const r = runScript(['Library 2', "Spare's SSD"], `-s\\ *) echo "Indexing enabled.";;\n*) echo "Error: could not resolve path"; exit 1;;`, ['/dev/disk5s2']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.made, []);
  assert.deepEqual(labels(r.said), ['A', 'B', 'C', 'D', 'E', 'ls', 'id', 'S', 'A', 'B', 'C', 'E', 'ls', 'id', 'S']);
  assert.ok(!fs.existsSync(path.join(os.tmpdir(), 'cineharbor-mdutil.txt')));
});

test('run for real: a disk that went away while the password was awaited is not touched — its folder has /Volumes\' own device number — and the next disk is still done', () => {
  const r = runScript(['Library 2', 'Spare SSD'], `*) echo "Indexing disabled.";;`, ['/dev/disk5s2', '/dev/disk6s1'], ['/bin/sh'], ['Library 2']);
  assert.equal(r.code, 0);
  assert.deepEqual(labels(r.said), ['gone', 'A', 'S']);
  assert.equal(r.said.split('\n')[0], `${r.mounts[0]} gone: not mounted`);
  // mdutil was never called for it: not by its path, not by its device node, not from inside its folder.
  assert.deepEqual(r.asked, [['-i', 'off', '-d', r.mounts[1]], ['-s', r.mounts[1]]]);
});

test('run for real: when it cannot be found out whether the disk is there (stat fails, or says nothing, for the disk or for /Volumes), nothing is run for it', () => {
  for (const statRule of [`*'Library 2') exit 1;;`, `*'Library 2') ;;`, `/Volumes) exit 1;;`, `/Volumes) ;;`]) {
    const r = runScript(['Library 2'], `*) echo "Indexing disabled.";;`, ['/dev/disk5s2'], ['/bin/sh'], [], statRule);
    assert.equal(r.code, 0, statRule);
    assert.deepEqual(labels(r.said), ['gone'], statRule);
    assert.deepEqual(r.asked, [], statRule);
  }
});

test('run for real: a way that prints a line starting with "Error" and still ends with 0 did not work, and the next way is tried; the first that works ends the tries', () => {
  for (const answer of ['Error: could not resolve path', '/x:\\nError: could not resolve path', '/x:\\n\\tError: unknown indexing state.', '\\tError: unknown indexing state.']) {
    const r = runScript(['Library 2'], `-i\\ off\\ -d\\ *) printf '${answer}\\n'; exit 0;;\n*) echo "Indexing disabled.";;`);
    assert.equal(r.code, 0);
    assert.deepEqual(labels(r.said), ['A', 'B', 'S'], answer);
  }
});

test('run for real: a disk named "Mirror 2" is not failed by the letters of its own name: the first way that works ends the tries', () => {
  const r = runScript(['Mirror 2'], `*) echo "$2 $3 $4:"; echo "	Indexing and searching disabled. No Error here, Mirror.";;`);
  assert.equal(r.code, 0);
  assert.deepEqual(labels(r.said), ['A', 'S']);
  assert.match(r.said, /^A: off -d .*Mirror 2:$/m);
});

test('run for real: the fifth way runs inside the disk\'s own folder, and works where the four before it did not', () => {
  const r = runScript(['Library 2'], `-i\\ off\\ .) echo "in $PWD: Indexing disabled.";;\n-s\\ *) echo "Indexing disabled.";;\n*) exit 3;;`, ['/dev/disk5s2']);
  assert.equal(r.code, 0);
  assert.deepEqual(labels(r.said), ['A', 'B', 'C', 'D', 'E', 'S']);
  assert.match(r.said, /^E: in .*Library 2: Indexing disabled\. \[exit 0\]$/m);
});

test('run for real: names with a space, an apostrophe, a double quote and a backslash reach mdutil as one argument each, letter for letter', () => {
  const names = ['Library 2', "Spare's SSD", 'Spare "SSD" \\ 2', "$(touch x) `y` ; 'z' &"];
  const r = runScript(names, `*) echo "Error"; exit 1;;`);
  assert.equal(r.code, 0);
  assert.equal(r.asked.length, names.length * 5);
  for (const [i, m] of r.mounts.entries()) {
    assert.deepEqual(r.asked.slice(i * 5, i * 5 + 5), [['-i', 'off', '-d', m], ['-i', 'off', m], ['-i', 'off', m], ['-i', 'off', '.'], ['-s', m]]);
  }
  assert.equal(labels(r.said).join(' '), names.map(() => 'A B C E ls id S').join(' '));
  // Nothing in a name was run: no file "x" was made.
  assert.deepEqual(r.made, []);
});

test('run for real: when mdutil is not there at all, every way fails, ls says what is there, and the script still ends well', () => {
  const dir = tmp();
  const mount = path.join(dir, 'Library 2');
  fs.mkdirSync(mount);
  const stat = path.join(dir, 'stat-stand-in');
  fs.writeFileSync(stat, '#!/bin/sh\ncase "$3" in /Volumes) echo 1;; *) echo 2;; esac\n', { mode: 0o755 });
  const cmd = adminCommand([{ mount }]).split(MDUTIL).join(`'${path.join(dir, 'no-such-tool')}'`).split(STAT).join(`'${stat}'`);
  const said = execFileSync('/bin/sh', ['-c', cmd], { stdio: 'pipe' }).toString(); // throws on any exit code but 0
  assert.deepEqual(labels(said), ['A', 'B', 'C', 'E', 'ls', 'id', 'S']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('run for real by bash as sh (what /bin/sh is on a Mac): the same order, the same end, a gone disk left alone', { skip: fs.existsSync('/bin/bash') ? false : 'no bash here' }, () => {
  const r = runScript(['Library 2', "Spare's SSD", 'Mirror 2'], `*Library*) echo "Error: could not resolve path"; exit 1;;\n-i\\ off\\ .) case "$PWD" in *Library*) exit 1;; esac; echo "Indexing disabled.";;\n*\\ /dev/disk6s1) echo "Indexing disabled.";;\n-s\\ *) echo "Indexing disabled.";;\n*) exit 1;;`, ['/dev/disk5s2', '/dev/disk6s1'], ['/bin/bash', '--posix'], ['Mirror 2']);
  assert.equal(r.code, 0);
  assert.deepEqual(labels(r.said), ['A', 'B', 'C', 'D', 'E', 'ls', 'id', 'S', 'A', 'B', 'C', 'D', 'S', 'gone']);
  assert.deepEqual(r.asked[9], ['-i', 'off', '/dev/disk6s1']);
  assert.deepEqual(r.made, []);
});

// ── The whole try: as the user first, the password only for what is left ──

const disk = (name: string, indexing: IndexingState['indexing'], device = '/dev/disk4s1'): IndexingState => ({ name, mount: `/Volumes/${name}`, device, indexing, marker: true });

test('indexing that the user\'s own mdutil turns off asks for no password at all', async (t) => {
  t.after(() => Object.assign(mac, real));
  const state = new Map<string, 'on' | 'off'>([['Library Disk', 'on'], ['Library 2', 'off']]);
  const asked: string[][] = [];
  mac.states = async () => [...state].map(([n, i]) => disk(n, i));
  mac.mounted = () => true;
  mac.asUser = async (args) => {
    asked.push(args);
    if (args[0] === '-d') state.set('Library Disk', 'off');
    return '/Volumes/Library Disk:\n\tIndexing and searching disabled.\n';
  };
  mac.askAsAdmin = () => assert.fail('the password was asked for');
  const r = await stopIndexingWithPassword();
  assert.deepEqual({ ok: r.ok, disks: r.disks, error: r.error }, { ok: true, disks: ['Library Disk'], error: undefined });
  // Only the disk that was on, and only the two commands of the ruling.
  assert.deepEqual(asked, [['-i', 'off', '/Volumes/Library Disk'], ['-d', '/Volumes/Library Disk']]);
  assert.deepEqual(r.log, ['Indexing: as the user, macOS said: /Volumes/Library Disk: Indexing and searching disabled. | /Volumes/Library Disk: Indexing and searching disabled.']);
});

test('what the user\'s mdutil could not turn off is asked of the administrator, for those disks only, and everything macOS answered goes to the log in one line', async (t) => {
  t.after(() => Object.assign(mac, real));
  const state = new Map<string, 'on' | 'off'>([['Library Disk', 'on'], ['Library 2', 'on']]);
  const scripts: string[] = [];
  mac.states = async () => [...state].map(([n, i]) => disk(n, i, n === 'Library 2' ? '/dev/disk5s2' : '/dev/disk4s1'));
  mac.asUser = async (args) => (args[0] === '-d' && args[1].endsWith('Library Disk') ? (state.set('Library Disk', 'off'), 'ok') : 'Error: unable to perform operation.  (-400)');
  const answer = `A: Error: could not resolve path \`/Volumes/Library 2'. [exit 1]\n${'B: Error: could not resolve path. [exit 1]\n'.repeat(80)}`;
  mac.mounted = () => true;
  // What the script printed comes back from the prompt itself (AppleScript ends its lines with a return).
  mac.askAsAdmin = async (script) => (scripts.push(script), answer.replace(/\n/g, '\r'));
  const r = await stopIndexingWithPassword();
  assert.deepEqual(scripts, [appleScriptFor(adminCommand([{ mount: '/Volumes/Library 2', device: '/dev/disk5s2' }]))]);
  // The screen gets the disks' names only; macOS's own words are for the log.
  assert.deepEqual({ ok: r.ok, error: r.error, disks: r.disks }, { ok: false, error: 'still_on: Library 2', disks: ['Library Disk'] });
  assert.equal(r.log?.length, 2);
  const line = r.log![1];
  assert.ok(line.startsWith("Indexing: macOS said: A: Error: could not resolve path `/Volumes/Library 2'. [exit 1] B: Error"));
  assert.ok(!line.includes('\n'));
  assert.equal(line.length, 'Indexing: macOS said: '.length + 2000);
});

test('a disk that is not there is asked nothing: not as the user, not in the administrator\'s script — also one that goes away during the user\'s tries', async (t) => {
  t.after(() => Object.assign(mac, real));
  let there = ['/Volumes/Library Disk', '/Volumes/Library 2', '/Volumes/Spare SSD'];
  const scripts: string[] = [];
  const asked: string[] = [];
  mac.states = async () => [disk('Library Disk', 'on'), disk('Library 2', 'on', '/dev/disk5s2'), disk('Spare SSD', 'on', '/dev/disk6s1'), disk('Fast SSD', 'on', '/dev/disk7s1')];
  mac.mounted = (m) => there.includes(m);
  mac.asUser = async (args) => {
    asked.push(args.join(' '));
    // The second disk drops off the bus while the user's mdutil runs on the third.
    if (args[1] === '/Volumes/Spare SSD') there = there.filter((m) => m !== '/Volumes/Library 2');
    return 'Error: unable to perform operation.  (-400)';
  };
  mac.askAsAdmin = async (script) => (scripts.push(script), '');
  await stopIndexingWithPassword();
  // "Fast SSD" was never there: nothing was asked about it.
  assert.ok(!asked.some((a) => a.includes('Fast SSD')));
  assert.deepEqual(scripts, [appleScriptFor(adminCommand([{ mount: '/Volumes/Library Disk', device: '/dev/disk4s1' }, { mount: '/Volumes/Spare SSD', device: '/dev/disk6s1' }]))]);
  // With no disk there at all, nobody is asked for a password.
  there = [];
  scripts.length = 0;
  assert.deepEqual(await stopIndexingWithPassword(), { ok: true, disks: [] });
  assert.deepEqual(scripts, []);
});

test('a prompt that printed nothing is said so in the log, and the try still ends', async (t) => {
  t.after(() => Object.assign(mac, real));
  let indexing: 'on' | 'off' = 'on';
  mac.states = async () => [disk('Library 2', indexing)];
  mac.mounted = () => true;
  mac.asUser = async () => 'Error';
  mac.askAsAdmin = async () => ((indexing = 'off'), '');
  const r = await stopIndexingWithPassword();
  assert.deepEqual({ ok: r.ok, disks: r.disks }, { ok: true, disks: ['Library 2'] });
  assert.equal(r.log![1], 'Indexing: macOS said: (nothing)');
});

test('a second tap on "Turn indexing off" while the password is asked does not open a second prompt', async (t) => {
  t.after(() => Object.assign(mac, real));
  let indexing: 'on' | 'off' = 'on';
  let prompts = 0;
  let answer = () => {};
  mac.states = async () => [{ name: 'Library', mount: '/Volumes/Library', indexing, marker: false }];
  mac.mounted = () => true;
  mac.asUser = async () => 'Error: unable to perform operation.';
  mac.askAsAdmin = () => {
    prompts++;
    // The owner types the password a while later.
    return new Promise((r) => (answer = () => ((indexing = 'off'), r(''))));
  };
  const first = stopIndexingWithPassword();
  await new Promise((r) => setTimeout(r, 5));
  const second = stopIndexingWithPassword();
  answer();
  assert.deepEqual({ ...(await first), log: undefined }, { ok: true, disks: ['Library'], log: undefined });
  assert.deepEqual({ ...(await second), log: undefined }, { ok: true, disks: ['Library'], log: undefined });
  assert.equal(prompts, 1);
  // Once answered, a new tap asks afresh (here: nothing left to turn off).
  assert.deepEqual(await stopIndexingWithPassword(), { ok: true, disks: [] });
});

// ── The marker ──

test('the marker is left at once on a disk that is connected, once', async (t) => {
  t.after(() => Object.assign(mac, real));
  const dir = tmp();
  mac.mounted = () => true;
  const said: string[] = [];
  await markNow(dir, (m) => said.push(m));
  assert.ok(fs.existsSync(path.join(dir, MARKER)));
  assert.deepEqual(said, [`Asked macOS not to index: ${path.basename(dir)}`]);
  assert.equal(await leaveMarker(dir), 'there');
  await markNow(dir, (m) => said.push(m));
  assert.equal(said.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the marker is never written where the disk is not connected: the folder there is on the Mac\'s own disk', async (t) => {
  t.after(() => Object.assign(mac, real));
  const dir = tmp();
  mac.mounted = () => false;
  const said: string[] = [];
  await markNow(dir, (m) => said.push(m));
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(said, [`Indexing: the marker was not left on ${dir} (the disk is not connected there); the 10-minute round tries again`]);
  // As the app really asks: a path under /Volumes with no disk mounted there, and any path that is not a disk's top.
  Object.assign(mac, real);
  assert.equal(await leaveMarker('/Volumes/Spare SSD that is not there'), 'not_mounted');
  assert.equal(await leaveMarker(dir), 'not_mounted');
  assert.equal(await leaveMarker('/Volumes/Spare SSD/CineHarbor'), 'not_mounted');
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a marker that cannot be written fails nobody: it is logged, and the round tries again', async (t) => {
  t.after(() => Object.assign(mac, real));
  const dir = tmp();
  const gone = path.join(dir, 'Library 2');
  mac.mounted = () => true;
  const said: string[] = [];
  await assert.doesNotReject(markNow(gone, (m) => said.push(m)));
  assert.deepEqual(said, [`Indexing: the marker was not left on ${gone} (it could not be written); the 10-minute round tries again`]);
  // Nor does a log that throws, or a check of the disk that throws.
  await assert.doesNotReject(markNow(gone, () => assert.fail('log')));
  mac.mounted = () => assert.fail('check');
  assert.equal(await leaveMarker(dir), 'failed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the report\'s line for a disk says since when the marker is there, when that is known', () => {
  const dir = tmp();
  assert.equal(markerSince(dir), undefined);
  fs.writeFileSync(path.join(dir, MARKER), '');
  const since = markerSince(dir)!;
  assert.ok(Math.abs(since - Date.now()) < 60_000);
  fs.rmSync(dir, { recursive: true, force: true });
  const at = Date.UTC(2026, 10, 15, 18, 4, 11);
  const base = { name: 'Library 2', mount: '/Volumes/Library 2', indexing: 'on' as const, raw: '/Volumes/Library 2: Indexing enabled.' };
  assert.equal(reportLine({ ...base, marker: true, markerSince: at }), 'macOS indexing on Library 2: on (marker set since 2026-11-15T18:04:11.000Z) — mdutil: /Volumes/Library 2: Indexing enabled.');
  assert.equal(reportLine({ ...base, marker: true }), 'macOS indexing on Library 2: on (marker set) — mdutil: /Volumes/Library 2: Indexing enabled.');
  assert.equal(reportLine({ ...base, marker: false }), 'macOS indexing on Library 2: on — mdutil: /Volumes/Library 2: Indexing enabled.');
});

test('the stop request answers with the disks\' names only; what macOS said goes to Core\'s log, one line starting "Indexing: macOS said:"', async (t) => {
  t.after(() => Object.assign(mac, real));
  const { default: Fastify } = await import('fastify');
  const { diskRoutes } = await import('../src/routes/disks.ts');
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (l: string) => void lines.push(String(JSON.parse(l).msg)) } } });
  await app.register(diskRoutes, { disks: {} as never, state: { get: () => null, set: () => {} } as never });
  mac.states = async () => [disk('Library 2', 'on', '/dev/disk5s2')];
  mac.asUser = async () => 'Error: unable to perform operation.  (-400)';
  mac.mounted = () => true;
  mac.askAsAdmin = async () => "A: Error: could not resolve path `/Volumes/Library 2'. [exit 1]\rS: Error: could not resolve path `/Volumes/Library 2'. [exit 1]\r";
  const res = await app.inject({ method: 'POST', url: '/api/library-disks/indexing/stop' });
  assert.deepEqual(res.json(), { ok: false, error: 'still_on: Library 2', disks: [] });
  assert.ok(!res.body.includes('resolve'));
  assert.deepEqual(lines.filter((l) => l.startsWith('Indexing:')), [
    'Indexing: as the user, macOS said: Error: unable to perform operation. (-400) | Error: unable to perform operation. (-400)',
    "Indexing: macOS said: A: Error: could not resolve path `/Volumes/Library 2'. [exit 1] S: Error: could not resolve path `/Volumes/Library 2'. [exit 1]",
  ]);
  assert.ok(lines.includes('Turning macOS indexing off failed: still_on: Library 2'));
  await app.close();
});

test('a marker write that macOS holds does not hold Core: its pages go on answering (10 Dec 2026)', async (t) => {
  t.after(() => Object.assign(mac, real));
  const dir = tmp();
  mac.mounted = () => true;
  // A write that never ends, as one held until a window on the Mac's screen is answered.
  const realWrite = fs.promises.writeFile;
  let writes = 0;
  fs.promises.writeFile = (() => (writes++, new Promise(() => {}))) as never;
  t.after(() => (fs.promises.writeFile = realWrite));
  const held = leaveMarker(dir);
  // Core's own thread is free: a timer still fires while the write waits.
  assert.equal(await Promise.race([held.then(() => 'write'), new Promise((r) => setTimeout(() => r('timer'), 20))]), 'timer');
  assert.equal(writes, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
