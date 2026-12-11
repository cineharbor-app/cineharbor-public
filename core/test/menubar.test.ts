import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MENU_APP, MENU_LABEL, MenuBar, bundledMenuApp, launchdEnd, menuBarAnswer, menuPlist, menuQuitMark, type MenuBarMac } from '../src/system/menubar.ts';

/** A Mac's home and a version folder, each in a fresh temp folder. */
function mac(o: { bundled?: boolean; loaded?: boolean; running?: boolean; failCopy?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-menubar-'));
  const home = path.join(root, 'home');
  const appDir = path.join(home, 'Library', 'Application Support', 'CineHarbor', 'app');
  const bundled = bundledMenuApp(appDir, '1.0.0');
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  const build = (app: string, exe: string) => {
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'CineHarborMenu'), exe, { mode: 0o755 });
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist/>');
  };
  if (o.bundled !== false) build(bundled, 'icon v1');
  const calls: string[] = [];
  const world = { loaded: o.loaded ?? false, running: o.running ?? false };
  const m: MenuBarMac = {
    home,
    bundled,
    port: 8480,
    uid: 501,
    iconRuns: async () => (world.loaded ? world.running : false),
    launchctl: async (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'print') return world.loaded ? { code: 0, out: `state = ${world.running ? 'running' : 'not running'}\n` } : { code: 113, out: 'Could not find service' };
      if (args[0] === 'bootstrap') world.loaded = world.running = true;
      if (args[0] === 'bootout') world.loaded = world.running = false;
      if (args[0] === 'kickstart') world.running = true;
      return { code: 0, out: '' };
    },
    unquarantine: async () => {},
    wait: async () => {},
    now: () => Date.parse('2026-11-30T12:00:00Z'),
  };
  const installed = path.join(home, 'Applications', MENU_APP);
  const plist = path.join(home, 'Library', 'LaunchAgents', `${MENU_LABEL}.plist`);
  /** "Quit the icon" as the icon does it: it leaves its mark and ends. */
  const quit = () => {
    fs.mkdirSync(path.dirname(menuQuitMark(home)), { recursive: true });
    fs.writeFileSync(menuQuitMark(home), '');
    world.running = false;
  };
  return { m, home, bundled, installed, plist, calls, world, build, quit, exe: () => fs.readFileSync(path.join(installed, 'Contents', 'MacOS', 'CineHarborMenu'), 'utf8') };
}

test("the icon's service file starts it at login only, never again by itself after it is quit, and tells it Core's port", () => {
  const text = menuPlist('/Users/someone/Applications/CineHarbor Menu.app', 8480, '/Users/someone/Library/Logs/CineHarbor');
  assert.match(text, /<key>Label<\/key><string>app\.cineharbor\.menu<\/string>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /<key>KeepAlive<\/key><false\/>/);
  assert.match(text, /<string>--args<\/string><string>8480<\/string><\/array>/);
  assert.match(text, /<key>LimitLoadToSessionType<\/key><string>Aqua<\/string>/);
  assert.ok(text.trimEnd().endsWith('</plist>'));
  // A name with "&" or "<" in a home folder must not break the file.
  assert.match(menuPlist('/Users/someone/a&b/Applications/CineHarbor Menu.app', 8480, '/l'), /\/Users\/someone\/a&amp;b\//);
});

test('the icon follows the version that runs: its copy is looked for in that version\'s own folder', () => {
  assert.equal(bundledMenuApp('/x/app', '0.9.348'), path.join('/x/app', 'versions', '0.9.348', 'menubar', MENU_APP));
});

test('a version that carries the icon puts it in place, writes its service file and starts it the first time', async () => {
  const w = mac();
  const icon = new MenuBar(w.m);
  assert.equal(await icon.sync(), 'placed');
  assert.equal(w.exe(), 'icon v1');
  assert.ok(fs.statSync(path.join(w.installed, 'Contents', 'MacOS', 'CineHarborMenu')).mode & 0o100, 'still a program');
  assert.match(fs.readFileSync(w.plist, 'utf8'), /<string>\/usr\/bin\/open<\/string><string>-a<\/string><string>[^<]*CineHarbor Menu\.app<\/string>/);
  assert.deepEqual(w.calls, ['print gui/501/app.cineharbor.menu', `bootstrap gui/501 ${w.plist}`]);
  assert.match(icon.said()!.state, /put in place and started/);
});

test('a restart of Core with the same icon changes nothing, and never starts again an icon the owner quit', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.quit();
  w.calls.length = 0;
  const before = fs.statSync(w.installed).ino;
  assert.equal(await new MenuBar(w.m).sync(), 'same-quit');
  assert.deepEqual(w.calls, ['print gui/501/app.cineharbor.menu'], 'only asked whether it is loaded');
  assert.equal(fs.statSync(w.installed).ino, before, 'not copied again');
  assert.equal(w.world.running, false);
});

test('an update with a new icon replaces it whole and starts the new one only when the old one was running', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.build(w.bundled, 'icon v2');
  w.calls.length = 0;
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-restarted');
  assert.equal(w.exe(), 'icon v2');
  assert.deepEqual(w.calls, ['print gui/501/app.cineharbor.menu', 'kickstart -k gui/501/app.cineharbor.menu', 'print gui/501/app.cineharbor.menu']);
  assert.deepEqual(fs.readdirSync(path.dirname(w.installed)), [MENU_APP], 'no draft or old copy left beside it');

  // The owner quit it: the new one is in place for the next login, and not started now.
  w.quit();
  w.build(w.bundled, 'icon v3');
  w.calls.length = 0;
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-not-running');
  assert.equal(w.exe(), 'icon v3');
  assert.deepEqual(w.calls, ['print gui/501/app.cineharbor.menu']);
});

test('a version without the icon (or a rollback to one) leaves the icon in place as it is', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  fs.rmSync(w.bundled, { recursive: true });
  w.calls.length = 0;
  const icon = new MenuBar(w.m);
  assert.equal(await icon.sync(), 'none');
  assert.equal(w.exe(), 'icon v1');
  assert.deepEqual(w.calls, []);
  assert.match(icon.said()!.state, /not in this version/);
});

test('a copy of the icon cut off half way (Core stopped in the middle) is put right at the next start', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  // Cut between "old copy moved aside" and "new copy moved in": only the draft and the old copy are there.
  fs.renameSync(w.installed, `${w.installed}.old`);
  fs.mkdirSync(`${w.installed}.new/Contents`, { recursive: true });
  fs.writeFileSync(`${w.installed}.new/Contents/half`, '');
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-restarted');
  assert.equal(w.exe(), 'icon v1');
  assert.deepEqual(fs.readdirSync(path.dirname(w.installed)), [MENU_APP]);
});

test('a broken icon never stops Core: launchctl that fails or hangs is said, not thrown, and an unknown answer starts nothing', async () => {
  const w = mac();
  w.m.launchctl = async () => {
    throw new Error('launchctl timed out');
  };
  const icon = new MenuBar(w.m);
  const out = await icon.sync();
  assert.match(out, /^failed: launchctl timed out/);
  assert.match(icon.said()!.state, /could not be put in place: launchctl timed out/);

  // launchctl answers with an error that is not "no such service": could not find out, so nothing is started.
  const v = mac();
  const calls: string[] = [];
  v.m.launchctl = async (args) => (calls.push(args[0]), { code: 5, out: 'Input/output error' });
  assert.match(await new MenuBar(v.m).sync(), /^failed: /);
  assert.deepEqual(calls, ['print']);
});

test('two syncs at once are one run', async () => {
  const w = mac();
  const icon = new MenuBar(w.m);
  const [a, b] = await Promise.all([icon.sync(), icon.sync()]);
  assert.equal(a, 'placed');
  assert.equal(b, 'placed');
  assert.equal(w.calls.filter((c) => c.startsWith('bootstrap')).length, 1);
});

test('a service file that changed (another port) is loaded again, which starts the icon', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.calls.length = 0;
  assert.equal(await new MenuBar({ ...w.m, port: 8481 }).sync(), 'reloaded');
  assert.match(fs.readFileSync(w.plist, 'utf8'), /<string>8481<\/string>/);
  assert.deepEqual(w.calls, ['print gui/501/app.cineharbor.menu', 'bootout gui/501/app.cineharbor.menu', 'print gui/501/app.cineharbor.menu', `bootstrap gui/501 ${w.plist}`]);
});

const ok = { id: 'engines', level: 'ok' as const };
const at = Date.parse('2026-11-30T12:00:00Z');

test("the icon's answer: all well, or how many things need a look, in the language of CineHarbor's settings", () => {
  const off = { configured: false, sending: null };
  assert.deepEqual(menuBarAnswer({ items: [ok, { id: 'disk', level: 'info' }], lang: 'en', setupComplete: true, report: off, now: at }), { level: 'ok', lang: 'en', line: 'Everything works', report: 'off', reportLine: null });
  assert.equal(menuBarAnswer({ items: [ok], lang: 'he', setupComplete: true, report: off, now: at }).line, 'הכול עובד');
  const one = menuBarAnswer({ items: [ok, { id: 'vpn', level: 'error' }], lang: 'en', setupComplete: true, report: off, now: at });
  assert.equal(one.level, 'look');
  assert.equal(one.line, 'One thing needs a look');
  const two = menuBarAnswer({ items: [{ id: 'vpn', level: 'error' }, { id: 'disk', level: 'warn' }], lang: 'he', setupComplete: true, report: off, now: at });
  assert.equal(two.line, '2 דברים דורשים תשומת לב');
  // "A part of the check got no answer" is not a problem of its own.
  assert.equal(menuBarAnswer({ items: [ok, { id: 'notKnown', level: 'warn' }], lang: 'en', setupComplete: true, report: off, now: at }).level, 'ok');
  // A check that took too long says so, without calling it a problem.
  assert.deepEqual(((a) => [a.level, a.line])(menuBarAnswer({ items: null, lang: 'en', setupComplete: true, report: off, now: at })), ['ok', 'Running (still checking)']);
  assert.deepEqual(((a) => [a.level, a.line])(menuBarAnswer({ items: [ok], lang: 'en', setupComplete: false, report: off, now: at })), ['look', 'Setup is not finished']);
});

test("the icon offers a system report only when sending is set up, and says how the last one went for ten minutes", () => {
  const base = { items: [ok], lang: 'en' as const, setupComplete: true, now: at };
  assert.equal(menuBarAnswer({ ...base, report: { configured: true, sending: null } }).report, 'ready');
  assert.equal(menuBarAnswer({ ...base, report: { configured: true, sending: { state: 'sending' } } }).report, 'sending');
  const sent = menuBarAnswer({ ...base, report: { configured: true, sending: { state: 'sent', finishedAt: at - 60_000 } } });
  assert.equal(sent.report, 'ready');
  assert.match(sent.reportLine!, /^Report sent at \d\d:\d\d$/);
  assert.match(menuBarAnswer({ ...base, lang: 'he', report: { configured: true, sending: { state: 'failed', finishedAt: at - 60_000 } } }).reportLine!, /הדוח לא נשלח/);
  assert.equal(menuBarAnswer({ ...base, report: { configured: true, sending: { state: 'sent', finishedAt: at - 11 * 60_000 } } }).reportLine, null);
});

test('a new icon that closes itself right after an update (the old one was still closing) is started once more (30 November 2026)', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.build(w.bundled, 'icon v2');
  // The first start finds the old icon still closing, takes it for a second copy and quits.
  let starts = 0;
  const launchctl = w.m.launchctl;
  w.m.launchctl = async (args) => {
    const r = await launchctl(args);
    if (args[0] === 'kickstart' && ++starts === 1) w.world.running = false;
    return r;
  };
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-restarted');
  assert.equal(starts, 2);
  assert.equal(w.world.running, true);
});

test('a new icon that will not stay up after two starts is said, not taken for the owner\'s quit', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.build(w.bundled, 'icon v2');
  const launchctl = w.m.launchctl;
  w.m.launchctl = async (args) => {
    const r = await launchctl(args);
    if (args[0] === 'kickstart') w.world.running = false;
    return r;
  };
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-not-started');
});

test('an icon that closed by itself (no quit mark) is started again at the next start of Core, and stays quit after the owner\'s quit (1 December 2026)', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  // An update's race left it closed; the update after it brought the same icon: it used to stay away for good.
  w.world.running = false;
  w.calls.length = 0;
  assert.equal(await new MenuBar(w.m).sync(), 'same-restarted');
  assert.equal(w.world.running, true);
  // Looked at, looked at again a moment later (launchd may be starting it), then started.
  assert.deepEqual(w.calls, ['print gui/501/app.cineharbor.menu', 'print gui/501/app.cineharbor.menu', 'kickstart -k gui/501/app.cineharbor.menu', 'print gui/501/app.cineharbor.menu']);

  // With a new icon in the package it is replaced and started all the same.
  w.world.running = false;
  w.build(w.bundled, 'icon v2');
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-restarted');
  assert.equal(w.world.running, true);

  // The owner quits it: neither a restart nor an update starts it.
  w.quit();
  w.calls.length = 0;
  assert.equal(await new MenuBar(w.m).sync(), 'same-quit');
  w.build(w.bundled, 'icon v3');
  assert.equal(await new MenuBar(w.m).sync(), 'replaced-not-running');
  assert.equal(w.calls.filter((c) => c.startsWith('kickstart')).length, 0);
  assert.equal(w.world.running, false);
});

test('an icon that closed by itself and will not stay up is said, and Core does not try more than twice', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.world.running = false;
  const launchctl = w.m.launchctl;
  let starts = 0;
  w.m.launchctl = async (args) => {
    const r = await launchctl(args);
    if (args[0] === 'kickstart') (starts++, (w.world.running = false));
    return r;
  };
  const icon = new MenuBar(w.m);
  assert.equal(await icon.sync(), 'same-not-started');
  assert.equal(starts, 2);
  assert.match(icon.said()!.state, /closed by itself, and it did not stay up/);
});

test('right after the Mac starts: an icon launchd brings up a moment later is not started again, and a start that fails or hangs is not a failure (1 December 2026)', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  // At the login Core looks first; launchd's own start of the icon comes a moment later.
  w.world.running = false;
  w.m.wait = async () => void (w.world.running = true);
  w.calls.length = 0;
  assert.equal(await new MenuBar(w.m).sync(), 'same');
  assert.equal(w.calls.filter((c) => c.startsWith('kickstart')).length, 0);

  // launchctl kickstart that ends in an error (timed out): the icon is looked at, and started once more.
  const v = mac();
  await new MenuBar(v.m).sync();
  v.world.running = false;
  const launchctl = v.m.launchctl;
  let tries = 0;
  v.m.launchctl = async (args) => {
    if (args[0] === 'kickstart' && ++tries === 1) throw new Error('launchctl kickstart: Command failed');
    return launchctl(args);
  };
  assert.equal(await new MenuBar(v.m).sync(), 'same-restarted');
  assert.equal(tries, 2);
});

test("an icon that does not stay up is said with launchd's own words on how it ended (1 December 2026: it died at once, its log empty)", async () => {
  assert.equal(launchdEnd('\tstate = not running\n\truns = 3\n\tlast exit code = 1\n'), 'runs 3, last exit code 1');
  assert.equal(launchdEnd('\tlast terminating signal = Killed: 9\n'), 'last terminating signal Killed: 9');
  assert.equal(launchdEnd('state = running\n'), null);
  const w = mac();
  await new MenuBar(w.m).sync();
  w.world.running = false;
  const launchctl = w.m.launchctl;
  w.m.launchctl = async (args) => {
    if (args[0] === 'kickstart') return { code: 0, out: '' };
    if (args[0] === 'print') return { code: 0, out: '\tstate = not running\n\truns = 4\n\tlast exit code = 0\n\tlast terminating signal = Killed: 9\n' };
    return launchctl(args);
  };
  const icon = new MenuBar(w.m);
  assert.equal(await icon.sync(), 'same-not-started');
  assert.match(icon.said()!.state, /\(launchd: runs 4, last exit code 0, last terminating signal Killed: 9\)$/);
});

test("launchd starts the icon through macOS's own open, never its program itself (1 December 2026: \"Launch Constraint Violation\" at every start after an update)", () => {
  const text = menuPlist('/Users/someone/Applications/CineHarbor Menu.app', 8480, '/l');
  assert.match(text, /<array><string>\/usr\/bin\/open<\/string><string>-a<\/string><string>\/Users\/someone\/Applications\/CineHarbor Menu\.app<\/string><string>--args<\/string><string>8480<\/string><\/array>/);
  assert.ok(!text.includes('Contents/MacOS'), 'not the program inside the app');
});

test('whether the icon runs is told by its own program, and not knowing starts nothing', async () => {
  const w = mac();
  await new MenuBar(w.m).sync();
  w.m.iconRuns = async () => null;
  w.calls.length = 0;
  const out = await new MenuBar(w.m).sync();
  assert.match(out, /^failed: could not tell whether the icon runs/);
  assert.equal(w.calls.filter((c) => c.startsWith('kickstart')).length, 0);
});
