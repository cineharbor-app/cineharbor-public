// Home as Core keeps the VPN, for the driving tests: GET /api/vpn/credentials (the VPN read) and POST /api/vpn/use
// answer as core/src/routes/stack.ts and core/src/vpn/stored.ts do, step by step, with the same codes (guarded there by
// core/test/vpnuse.test.ts). A mock kinder than home would hide the page's bugs, so nothing is left out: NordVPN may
// answer later (`nord` returns a promise: home waits, then asks steps 1 and 2 again before it writes). Left out: the
// engines' phase that cannot be read (no test of the page needs it; it only decides whether home starts). The two older
// routes answer as Core does too, and a test fails if the page sends either. `home` is what is stored now (never
// printed: it holds a key).
import { reply } from '../mocks.mjs';

const isTag = (v) => typeof v === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const KEY_FIELDS = ['nordvpnToken', 'wireguardPrivateKey', 'wireguardAddresses', 'wireguardPresharedKey'];
/** Core's readWgKey: 43 base64 characters and one "=" (a field name and quotes around it may come with it). */
const readWgKey = (text, field) => {
  const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/s, '$2').trim();
  const v = unquote(unquote(text).replace(new RegExp(`^${field}\\s*=`, 'i'), ''));
  return /^[A-Za-z0-9+/]{43}=$/.test(v) ? v : null;
};
/** Text of at most `max` characters, trimmed; undefined when not sent; null when it is not such text. */
const text = (v, max) => (v === undefined ? undefined : typeof v === 'string' && v.trim().length <= max ? v.trim() : null);
export const keyForOf = (vpn) => (vpn.provider === 'nordvpn' ? 'nordvpn' : vpn.provider === 'other' && vpn.otherProvider ? `other:${vpn.otherProvider}` : null);

function chooseVpn(sent) {
  const provider = sent.provider;
  if (provider !== 'nordvpn' && provider !== 'other' && provider !== 'none') return { error: 'provider_required' };
  const name = text(sent.otherProvider, 64);
  if (provider === 'other' && !name) return { error: 'provider_required' };
  const country = text(sent.serverCountries, 100);
  const city = text(sent.serverCity, 100);
  if (name === null || country === null || city === null) return { error: 'bad_request' };
  const vpn = { provider };
  if (name) vpn.otherProvider = name;
  if (country) vpn.serverCountries = country;
  if (city && country && country !== 'auto') vpn.serverCity = city;
  return { vpn };
}

function placeInto(stored, place) {
  const country = text(place.serverCountries, 100);
  const city = text(place.serverCity, 100);
  if (!country || city === null) return { error: 'bad_request' };
  if (!keyForOf(stored)) return { error: 'provider_required' };
  const { serverCity: _old, ...rest } = stored;
  const vpn = { ...rest, serverCountries: country };
  if (city && country !== 'auto' && country === stored.serverCountries) vpn.serverCity = city;
  return { vpn };
}

/**
 * The fixtures for the VPN routes over `base`, and `home`: `settings` (with `vpn`), `secrets`, `keyFor`, `tag`,
 * `held` (the holds), `phase` (the engines': 'idle' means not started in this run of Core), `nord(token)` ('ok',
 * 'refused' or 'unreachable', or a promise of one: home waits for it). `uses` lists the bodies POST /api/vpn/use got, `stored` counts its writes, `starts`
 * the starts it asked for, `applies` the starts asked by POST /api/stack/apply, `older` the two older routes' writes.
 * `elsewhere(vpn)` is another device storing a choice.
 */
export function vpnHome(base, { settings, secrets = {}, keyFor = null, tag = null, held = [], phase = 'ready', nord = () => 'ok' }) {
  const home = {
    settings,
    secrets: { wireguardPrivateKey: '', wireguardAddresses: '', wireguardPresharedKey: '', nordvpnToken: '', ...secrets },
    keyFor,
    tag,
    held,
    phase,
    nord,
    uses: [],
    stored: 0,
    starts: 0,
    applies: 0,
    older: [],
  };
  let homeTags = 0;
  const read = () => ({
    vpn: home.settings.vpn,
    hasKey: !!home.secrets.wireguardPrivateKey,
    hasPresharedKey: !!home.secrets.wireguardPresharedKey,
    hasNordToken: !!home.secrets.nordvpnToken,
    keyFor: home.keyFor,
    tag: home.tag,
    held: home.held,
  });
  const answer = () => ({ ok: true, ...read() });
  const start = (r) => {
    if (r.apply === false && home.phase === 'idle') return;
    home.starts++;
  };
  const refuse = (status, error) => reply(status, { error });

  const use = (req) => {
    const r = req.body;
    home.uses.push(r);
    if (!isObject(r) || !isTag(r.tag) || !(r.on === null || isTag(r.on))) return refuse(400, 'bad_request');
    if ((r.vpn === undefined) === (r.place === undefined)) return refuse(400, 'bad_request');
    if ((r.vpn !== undefined && !isObject(r.vpn)) || (r.place !== undefined && !isObject(r.place))) return refuse(400, 'bad_request');
    if (KEY_FIELDS.some((k) => r[k] !== undefined && typeof r[k] !== 'string')) return refuse(400, 'bad_request');
    if (r.apply !== undefined && typeof r.apply !== 'boolean') return refuse(400, 'bad_request');
    // 1. Already taken; 2. stale.
    if (home.tag === r.tag) return taken(r);
    if (home.tag !== r.on) return refuse(409, 'vpn_changed');
    // 3. The choice.
    const choice = r.place ? placeInto(home.settings.vpn, r.place) : chooseVpn(r.vpn);
    if (choice.error) return refuse(400, choice.error);
    const { vpn } = choice;
    const owner = keyForOf(vpn);
    // 4. The keys: only the chosen provider's own boxes; a place keeps the stored key.
    const typed = (k) => (r.place ? '' : (r[k]?.trim() ?? ''));
    let keys = null;
    if (vpn.provider === 'none') {
      // the keys and whose they are stay
    } else if (vpn.provider === 'other' && typed('wireguardPrivateKey')) {
      const privateKey = readWgKey(typed('wireguardPrivateKey'), 'PrivateKey');
      if (!privateKey) return refuse(400, 'private_key_invalid');
      const psk = typed('wireguardPresharedKey');
      const presharedKey = psk ? readWgKey(psk, 'PresharedKey') : '';
      if (presharedKey === null) return refuse(400, 'preshared_key_invalid');
      keys = { wireguardPrivateKey: privateKey, wireguardAddresses: typed('wireguardAddresses'), wireguardPresharedKey: presharedKey };
    } else if (vpn.provider === 'other' && (typed('wireguardAddresses') || typed('wireguardPresharedKey'))) {
      return refuse(400, 'key_required');
    } else if (vpn.provider === 'nordvpn' && typed('nordvpnToken')) {
      // 5. NordVPN: `nord` answers at once, or later (a promise: home waits, as it does for up to 15 seconds).
      const token = typed('nordvpnToken');
      const after = (said) => {
        if (said !== 'ok') {
          if (home.tag === r.tag) return taken(r);
          return said === 'refused' ? refuse(400, 'nordvpn_token_invalid') : refuse(503, 'nordvpn_unreachable');
        }
        // Steps 1 and 2 asked again after the wait, in the same step as the write.
        if (home.tag === r.tag) return taken(r);
        if (home.tag !== r.on) return refuse(409, 'vpn_changed');
        return write(r, vpn, owner, { nordvpnToken: token, wireguardPrivateKey: `${'N'.repeat(43)}=`, wireguardAddresses: '', wireguardPresharedKey: '' });
      };
      const said = home.nord(token);
      return typeof said?.then === 'function' ? said.then(after) : after(said);
    } else if (home.keyFor !== owner || !home.secrets.wireguardPrivateKey) {
      return refuse(409, 'key_missing');
    }
    return write(r, vpn, owner, keys);
  };
  const taken = (r) => {
    const a = answer();
    start(r);
    return a;
  };
  // 6. The write, all of it; 7. the start; 8. the answer.
  const write = (r, vpn, owner, keys) => {
    home.settings = { ...home.settings, vpn };
    if (keys && owner) {
      home.secrets = { ...home.secrets, ...keys };
      home.keyFor = owner;
    }
    home.tag = r.tag;
    home.stored++;
    const a = answer();
    start(r);
    return a;
  };

  const fixtures = {
    ...base,
    '/api/settings': () => home.settings,
    // Another change of the settings: merged, and a `vpn` in it gives the tag a new value made at home, as Core does.
    'PATCH /api/settings': (req) => {
      const body = req.body ?? {};
      if (body.vpn) {
        home.older.push('PATCH /api/settings with vpn');
        home.settings = { ...home.settings, vpn: { ...home.settings.vpn, ...body.vpn } };
        home.tag = `home-${++homeTags}-0000`;
      }
      home.settings = { ...home.settings, ...body, vpn: home.settings.vpn };
      return home.settings;
    },
    '/api/vpn/credentials': () => read(),
    'POST /api/vpn/credentials': () => {
      home.older.push('POST /api/vpn/credentials');
      return reply(400, { error: 'not_for_this_page' });
    },
    'POST /api/vpn/use': use,
    'POST /api/stack/apply': () => {
      home.applies++;
      return { ok: true, held: home.held };
    },
  };
  /** Another device stores a choice through the new route (its own tag). */
  const elsewhere = (vpn, keyFor = home.keyFor) => {
    home.settings = { ...home.settings, vpn };
    home.keyFor = keyFor;
    home.tag = `other-device-${++homeTags}`;
  };
  return { fixtures, home, elsewhere, read };
}
