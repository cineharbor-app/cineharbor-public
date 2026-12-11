// Every named state, and picking them by name. A state is
//   { name: 'area/what', description, route, overrides?, steps?, fullPage?, focus?, settle? }
// overrides: fixtures on top of the base (an object, or ({ lang, width, now }) => object); see ../mocks.mjs.
// steps: taps after the page loaded (see ../steps.mjs). fullPage: false shoots only the screen (dialogs, bars).
// focus: the i18n key of a heading; the card under it is saved again on its own, as <file>.focus.png.
// app: true shows the page as inside the Android app (a stand-in bridge, ../appbridge.mjs); app: { offline: true, free }
// as inside an app that keeps copies for a flight (1.9).
// storage: { key: value } kept in the browser's localStorage before the page loads.
import home from './home.mjs';
import settings from './settings.mjs';
import titles from './titles.mjs';
import organize from './organize.mjs';
import player from './player.mjs';
import search from './search.mjs';
import vpn from './vpn.mjs';
import bar from './bar.mjs';
import lists from './lists.mjs';
import diskerase from './diskerase.mjs';
import silent from './silent.mjs';
import watch from './watch.mjs';
import kept from './kept.mjs';
import moveall from './moveall.mjs';
import movemac from './movemac.mjs';
import flight from './flight.mjs';
import fs from 'node:fs';

// Each private site installed in this build keeps the states of its own screens in its folder
// (tools/shots/sites/<name>/states/index.mjs, with its answers in fixtures.mjs there); the public copy has none.
const sitesDir = new URL('../sites/', import.meta.url);
const siteStates = [];
for (const d of fs.existsSync(sitesDir) ? fs.readdirSync(sitesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []) {
  const file = new URL(`${d}/states/index.mjs`, sitesDir);
  if (fs.existsSync(file)) siteStates.push(...(await import(file.href)).default);
}

export const STATES = [...home, ...titles, ...settings, ...organize, ...player, ...vpn, ...search, ...bar, ...lists, ...diskerase, ...silent, ...watch, ...kept, ...moveall, ...movemac, ...flight, ...siteStates];

for (const s of STATES) {
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(s.name)) throw new Error(`state name "${s.name}" must look like area/what`);
  if (!s.route?.startsWith('/') || !s.description) throw new Error(`state ${s.name} needs a route and a description`);
  if (STATES.filter((x) => x.name === s.name).length > 1) throw new Error(`state ${s.name} is defined twice`);
}

/** Names as given, or a whole area ("home" or "home/"); none means every state. */
export function pickStates(names) {
  if (!names.length) return { states: STATES, unknown: [] };
  const states = [];
  const unknown = [];
  for (const n of names) {
    const area = n.replace(/\/$/, '');
    const found = STATES.filter((s) => s.name === n || s.name.startsWith(`${area}/`));
    if (!found.length) unknown.push(n);
    for (const s of found) if (!states.includes(s)) states.push(s);
  }
  return { states, unknown };
}
