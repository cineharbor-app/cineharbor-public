#!/usr/bin/env node
// npm run shots -- [state ...] [--lang he,en] [--width 412,1280] [--out folder] [--strict] [--list]
// Renders screens of the built web UI in named states, with every /api answer mocked, and saves PNGs.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createMocks, layer, normalKey } from './mocks.mjs';
import { startServer } from './server.mjs';
import { shoot } from './shoot.mjs';
import { problems } from './report.mjs';
import { baseFixtures } from './fixtures/base.mjs';
import { STATES, pickStates } from './states/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD = path.join(REPO, 'core/public');

function parseArgs(argv) {
  const opts = { names: [], langs: ['he', 'en'], widths: [412, 1280], out: path.join(REPO, 'web-shots'), strict: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--list') opts.list = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--lang') opts.langs = value().split(',').filter(Boolean);
    else if (a === '--width') opts.widths = value().split(',').filter(Boolean).map(Number);
    else if (a === '--out') opts.out = path.resolve(value());
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else opts.names.push(a);
  }
  for (const l of opts.langs) if (l !== 'he' && l !== 'en') throw new Error(`--lang takes he and/or en, not "${l}"`);
  for (const w of opts.widths) if (!(w >= 200 && w <= 4000)) throw new Error(`--width takes pixel widths like 412,1280, not "${w}"`);
  return opts;
}

/** The newest file time under a folder (to tell whether the build is older than the sources). */
function newest(dir) {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}

function checkBuild() {
  const index = path.join(BUILD, 'index.html');
  if (!fs.existsSync(index)) {
    console.error(`No built UI in ${BUILD}.\nBuild it first:  npm run build -w web`);
    process.exit(1);
  }
  const src = path.join(REPO, 'web/src');
  if (fs.existsSync(src) && newest(src) > fs.statSync(index).mtimeMs)
    console.warn(`Note: the built UI in core/public is older than web/src, so the shots show the old screens.\nTo see your changes:  npm run build -w web\n`);
}

/** Playwright is not a dependency of CineHarbor: it comes from the machine (require() honours NODE_PATH). */
function loadPlaywright() {
  try {
    return createRequire(import.meta.url)('playwright');
  } catch {
    console.error(
      [
        'Playwright is not available. It is not a dependency of CineHarbor (and must not become one); make it',
        'available from outside the repository, for example:',
        '  npm install -g playwright && npx playwright install chromium',
        '  NODE_PATH="$(npm root -g)" npm run shots -- --list',
      ].join('\n'),
    );
    process.exit(1);
  }
}

function printList() {
  const w = Math.max(...STATES.map((s) => s.name.length));
  for (const s of STATES) console.log(`${s.name.padEnd(w)}  ${s.route.padEnd(14)}  ${s.description}`);
}

const fileName = (state, lang, width) => `${state.name.replaceAll('/', '-')}-${lang}-${width}.png`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')[1].replace(/^\/\/ /, ''));
    return 0;
  }
  if (opts.list) return printList(), 0;
  const { states, unknown } = pickStates(opts.names);
  if (unknown.length) {
    console.error(`No such state: ${unknown.join(', ')}  (npm run shots -- --list shows them all)`);
    return 1;
  }
  checkBuild();
  const { chromium } = loadPlaywright();
  fs.mkdirSync(opts.out, { recursive: true });

  let current = null;
  const server = await startServer(BUILD, () => current);
  const browser = await chromium.launch();
  const results = [];
  try {
    for (const state of states)
      for (const lang of opts.langs)
        for (const width of opts.widths) {
          const ctx = { lang, width, now: Date.now() };
          const overrides = typeof state.overrides === 'function' ? state.overrides(ctx) : state.overrides;
          current = createMocks(layer(baseFixtures(ctx), overrides), ctx);
          const file = path.join(opts.out, fileName(state, lang, width));
          let r;
          try {
            r = await shoot({ browser, baseUrl: server.url, state, lang, width, file });
          } catch (e) {
            r = { crashed: e.message.split('\n')[0], consoleErrors: [], pageErrors: [], failedRequests: [] };
          }
          r.missing = [...current.missing];
          // An override nothing asked for does not show on the screen: the state may not be what it says.
          r.unused = Object.keys(overrides ?? {}).filter((k) => !current.used(normalKey(k)));
          current = null;
          results.push({ state, lang, width, file, ...r });
          report(results.at(-1));
        }
  } finally {
    await browser.close();
    await server.close();
  }
  return summary(results, opts);
}

function report(r) {
  const found = problems(r);
  const extra = r.focusFile ? `  + ${path.basename(r.focusFile)}` : r.focusMissing ? `  (no heading "${r.focusMissing}" for the focus shot)` : '';
  const lines = [`${found.length ? '!!' : 'ok'}  ${path.basename(r.file)}${r.dir ? `  dir=${r.dir}` : ''}${r.height ? `  ${r.height}px tall` : ''}${extra}`];
  for (const p of found) lines.push(`      ${p}`);
  if (r.consoleErrors.length) lines.push(`      console errors: ${r.consoleErrors.slice(0, 3).join(' | ')}`);
  if (r.failedRequests.length) lines.push(`      failed requests: ${[...new Set(r.failedRequests)].join(', ')}`);
  if (r.missing.length) lines.push(`      no mock: ${r.missing.join(', ')}`);
  console.log(lines.join('\n'));
}

function summary(results, opts) {
  const bad = results.filter((r) => problems(r).length);
  const missing = new Set(results.flatMap((r) => r.missing));
  console.log(`\n${results.length} shots in ${opts.out}`);
  console.log(`${bad.length} with a problem (the !! lines: not taken, failed step, page error, empty page, unused override, something cut at the side, a closed select that cuts its words, the marked tab out of sight, something under the bar or the mini player)`);
  if (missing.size) console.log(`calls with no mock somewhere: ${[...missing].sort().join(', ')}`);
  console.log('Now LOOK at the pictures: a shot can pass every check and still show the wrong screen.');
  return opts.strict && bad.length ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e.message);
    process.exit(1);
  },
);
