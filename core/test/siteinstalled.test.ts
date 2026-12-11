// The boundary between the shared code and a private site, which the public copy relies on:
// it leaves the site's folders out and swaps the registries, and must still build. This test names no site, and holds
// in the copy too (no site folder, registries swapped).
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const HOMES = ['core/src/sites', 'web/src/sites'];
/** Inside a site's own folder (sites/<site>/…) of any workspace, tests and screenshots included. */
const inSite = (rel: string) => /(^|\/)sites\/[^/]+\//.test(rel) && /^(core\/src|core\/test|web\/src|tools\/shots|docs)\/sites\//.test(rel);
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

function sources(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else if (/\.(ts|tsx|mjs)$/.test(e.name)) out.push(r);
    }
  };
  if (fs.existsSync(path.join(root, dir))) walk(dir);
  return out;
}
/** Static and dynamic imports, with `import type` told apart (erased: no load). */
const importsOf = (text: string) =>
  [...text.matchAll(/^\s*(import\s+type\b|export\s+type\b)?[^'"\n]*?\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm)].map((m) => ({
    typeOnly: !!m[1],
    dynamic: !!m[3],
    spec: m[2] ?? m[3] ?? m[4],
  }));
const resolve = (from: string, spec: string) => path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
/**
 * A shim: a file that only passes on what moved into a site's folder (`export … from '…'` lines and comments), left at
 * the old path while the split goes on so old imports keep working. The last step of the split removes every one.
 */
const isShim = (text: string) => text.split('\n').every((l) => !l.trim() || /^\s*(\/\/|\/\*|\*)/.test(l) || /^\s*export\s.*\bfrom\s+['"][^'"]+['"];?\s*$/.test(l));

test("only a registry imports a site's folder: no other shared file, test or screen does", () => {
  const bad: string[] = [];
  for (const f of [...sources('core/src'), ...sources('core/test'), ...sources('web/src'), ...sources('tools/shots')]) {
    if (inSite(f) || HOMES.some((h) => new RegExp(`^${h}/installed[a-z]*\\.ts$`).test(f))) continue;
    const text = read(f);
    for (const i of importsOf(text)) {
      if (!i.spec.startsWith('.')) continue;
      const target = resolve(f, i.spec);
      if (inSite(target) && !isShim(text)) bad.push(`${f} imports ${target}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('each registry is its neutral file, or installs the sites whose folders are there, one line each; a site folder that is there is installed', () => {
  for (const home of HOMES) {
    const dir = path.join(root, home);
    const registries = fs.readdirSync(dir).filter((f) => /^installed[a-z]*\.ts$/.test(f));
    assert.ok(registries.includes('installed.ts'), `${home}/installed.ts`);
    const folders = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const reg of registries) {
      const neutral = reg.replace(/^installed/, 'none');
      assert.ok(fs.existsSync(path.join(dir, neutral)), `${home}/${neutral} is the neutral file of ${reg}`);
      const text = read(`${home}/${reg}`);
      if (text === read(`${home}/${neutral}`)) {
        assert.deepEqual(folders, [], `${home}/${reg} installs no site, so no site folder is there`);
        continue;
      }
      // An import of the type, one import per site (its folder's entry), and the list of them.
      const code = text.split('\n').filter((l) => l.trim() && !/^\s*\/\//.test(l));
      const siteLines = code.filter((l) => !/^import type /.test(l) && !/^export const /.test(l));
      const installs = siteLines.map((l) => /^import \{ \w+ as (\w+) \} from '\.\/([\w-]+)\/[\w.-]+\.tsx?';$/.exec(l));
      assert.ok(installs.every(Boolean), `${home}/${reg} imports only sites' entries: ${siteLines.join(' | ')}`);
      assert.deepEqual(installs.map((m) => m![2]).sort(), folders, `${home}/${reg} installs every site whose folder is there, and only those`);
      const list = code.find((l) => /^export const installed\w*: readonly \w+\[\] = \[/.test(l));
      assert.ok(list, `${home}/${reg} exports the list`);
      assert.deepEqual([...list!.matchAll(/\b(\w+)\b(?=[,\]])/g)].map((m) => m[1]).sort(), installs.map((m) => m![1]).sort(), `${home}/${reg} lists each site it imports`);
    }
  }
});

test("a site's entry in Core imports at load only the shared site.ts and the site's own files (no import cycle with the shared code)", () => {
  const home = 'core/src/sites';
  for (const site of fs.readdirSync(path.join(root, home), { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const own = `${home}/${site.name}/`;
    const seen = new Set<string>();
    const visit = (f: string) => {
      if (seen.has(f)) return;
      seen.add(f);
      for (const i of importsOf(read(f))) {
        if (i.typeOnly || i.dynamic || !i.spec.startsWith('.')) continue;
        const target = resolve(f, i.spec);
        assert.ok(target === `${home}/site.ts` || target.startsWith(own), `${f} imports ${target} at load`);
        if (target.startsWith(own)) visit(target);
      }
    };
    visit(`${own}index.ts`);
  }
});

test("State now marks a private site's records found in a build with no site, and nothing when a site is installed or no record is there", async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const { sites, useSitesForTest } = await import('../src/sites/index.ts');
  const now = Date.parse('2026-11-10T12:00:00Z');
  const world = (stored: Record<string, unknown>) => ({ now, get: <T>(k: string) => (stored[k] as T) ?? null, holds: [], engines: { phase: 'ready' } });
  const records = { 'seed.guard': { abc: { seen: now - 60_000 } } };
  const marked = (w: ReturnType<typeof world>) => stateNow(w).filter((l) => l.machine === 'Private site');
  const installed = sites();
  const back = useSitesForTest([]);
  try {
    assert.deepEqual(marked(world(records)).map((l) => l.broken), [["a private site's data is here (1 torrent record(s)) but its part is missing from this build: its torrents are not protected"]]);
    assert.deepEqual(marked(world({})), []);
    assert.deepEqual(marked(world({ 'seed.guard': {} })), []);
    // The other things a site leaves (its mark, its downloads counted in part) are marked too: Core itself does not start
    // on such an install (sitedata.test.ts), but the handed-over page and a report read State now all the same.
    assert.deepEqual(marked(world({ 'sites.installed': { ids: ['alpha'], at: 1 } })).map((l) => l.broken), [["a private site's data is here but its part is missing from this build: its torrents are not protected"]]);
    assert.deepEqual(marked(world({ 'seed.partial': { abc: { seen: 1 } } })).length, 1);
  } finally {
    back();
  }
  // A build with its site: no such line, whatever is stored.
  if (installed.length) {
    const again = useSitesForTest(installed);
    try {
      assert.deepEqual(marked(world(records)), []);
    } finally {
      again();
    }
  }
});
