import type { FastifyInstance } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import type { Secrets, SecretsStore } from '../secrets.ts';
import type { SettingsStore } from '../settings.ts';
import { NORDVPN_REFUSED, nordCountries, nordlynxPrivateKey } from '../vpn/nordvpn.ts';
import { readWgKey } from '../stack/wgkey.ts';
import { libraryLocked } from './api.ts';
import { EngineSilent, SilentEngines } from '../engines/quick.ts';
import { KeptAnswers, marked } from '../engines/kept.ts';
import { inTransaction, type Db } from '../db.ts';
import { chooseVpn, isTag, keyForOf, nameKeyFor, newHomeTag, notePresharedPair, placeInto, setTag, storedTag, unknownKeyFor, vpnRead, whoseKey } from '../vpn/stored.ts';
import { sites } from '../sites/index.ts';

export async function stackRoutes(app: FastifyInstance, opts: { stack: StackManager; secrets: SecretsStore; settings: SettingsStore; state?: import('../discovery/candidates.ts').StateStore; db?: Db; silent?: SilentEngines; kept?: KeptAnswers; erasePending?: (mount: string) => Promise<boolean> }) {
  const { stack, secrets, settings } = opts;
  // For the three GET routes below that a screen reads to draw itself (the engines card, the VPN's line, Home's
  // health): a host or an engine that is silent is asked once, not by every look (engines/quick.ts).
  const ask = opts.silent ?? new SilentEngines();
  // Their last good answers, given at once while the next is asked for (engines/kept.ts); not given: none kept.
  const kept = opts.kept ?? KeptAnswers.none();

  // The holds say why the engines stay stopped (a library switch, Stop everything, a disconnected disk).
  // The card asks every two seconds. When the engines' host (Docker) is silent, and only then, the card gets at
  // once Core's own live part (the phase, the message, the error, the holds, the log) over the containers as they
  // were last seen, with `hostSilent` and when they were seen (`seenAt`); it says so in one line. With nothing seen
  // yet, or any other error, the answer is the error as before.
  //
  // What Docker said is kept (engines/kept.ts): the card gets the containers as last seen within a second, with Core's
  // own live part over them, while one look at Docker is out. Said as old (`stale`, `asOf`) only when it is; when that
  // look found the host silent, as before (`hostSilent`, `seenAt`).
  type Seen = { dockerRunning: boolean; containers: Awaited<ReturnType<StackManager['status']>>['containers'] };
  let lastSeen: { status: Seen; at: number } | null = null;
  // Why the last look that brought no whole answer failed: the host did not answer, or it answered and only its list of
  // the containers did not come back. The card says which (it is the route's memory; it only picks the words).
  let lastMiss: 'host' | 'list' = 'host';
  app.get('/api/stack/status', async (_req, reply) => {
    // (A view whose list of the containers got no answer is not kept: an empty list there tells nothing, rule 6.)
    const keep = (st: Seen & { containersNotKnown?: boolean }) => (st.containersNotKnown || (lastSeen = { status: { dockerRunning: st.dockerRunning, containers: st.containers }, at: Date.now() }), st);
    const s = await kept.serve<Seen & { silentSeenAt?: number; listNotKnown?: boolean }>('GET /api/stack/status', '', async () => {
      const st = await ask.quick('host', () => stack.status(), keep).then(keep, (err) => {
        if (!(err instanceof EngineSilent) || !lastSeen) throw err;
        return null;
      });
      if (!st || st.containersNotKnown) lastMiss = st ? 'list' : 'host';
      // A host that is silent with nothing kept here, or whose list of the containers got no answer: what this route saw
      // last, said as such (a part not known).
      if (st?.containersNotKnown && lastSeen) return { ...lastSeen.status, silentSeenAt: lastSeen.at, listNotKnown: true };
      return st ? { dockerRunning: st.dockerRunning, containers: st.containers, ...(st.containersNotKnown ? { listNotKnown: true } : {}) } : { ...lastSeen!.status, silentSeenAt: lastSeen!.at };
    }, (v) => (v.silentSeenAt || v.listNotKnown ? 'silent' : 'whole'));
    const live = { ...stack.statusOver({ dockerRunning: s.value.dockerRunning, containers: s.value.containers, containersNotKnown: s.value.listNotKnown }), holds: stack.holds() };
    const seenAt = s.value.silentSeenAt ?? (s.stale?.failed ? s.stale.asOf : null);
    // Only the list did not come back (the host answered): said as such (`listNotKnown`), never as a silent host.
    const listMiss = s.value.listNotKnown || (s.stale?.failed && lastMiss === 'list');
    if (seenAt) return listMiss ? { ...live, listNotKnown: true, seenAt: new Date(seenAt).toISOString() } : { ...live, hostSilent: true, seenAt: new Date(seenAt).toISOString() };
    if (s.value.listNotKnown) return { ...live, listNotKnown: true };
    return marked(reply, { value: live, stale: s.stale });
  });

  // While the engines are held, apply() does nothing until the hold is let go: `held` lets the page say so.
  app.post<{ Body?: { button?: boolean } }>('/api/stack/apply', async (req) => {
    // `button`: the owner's own tap ("Restart & reconfigure engines", the engines card's start). Only then may the
    // start's second try, should the first fail, make every engine again. The setup's own start by itself, and any
    // caller that does not say, makes again only what failed.
    stack.apply({ recreateAll: req.body?.button === true });
    return { ok: true, held: stack.holds() };
  });

  // Another disk is at a library disk's path, and the owner says it is the library disk now (replaced on
  // purpose under the same name): only the disk the screen showed, by its volume id (StackManager.adoptDisk).
  // Refused like the disks' routes (`libraryLocked`: a library move, Stop everything, a disk disconnected on
  // purpose), and while any other hold keeps the engines stopped (`held`, from adoptDisk).
  app.post<{ Body: { root?: string; uuid?: string } }>('/api/stack/adopt-disk', async (req, reply) => {
    const locked = opts.state ? libraryLocked(opts.state) : null;
    if (locked) return reply.code(409).send({ error: locked });
    // A disk whose erase was begun and never seen to end does not become the library disk this way either (it may be
    // half erased, or erased a minute from now). A question that fails is a doubt, and a doubt refuses.
    const mount = /^\/Volumes\/[^/]+/.exec(String(req.body?.root ?? ''))?.[0];
    if (mount && opts.erasePending && (await opts.erasePending(mount).catch(() => true))) return reply.code(409).send({ error: 'erase_pending' });
    // Asked again after the wait (rule 3).
    const again = opts.state ? libraryLocked(opts.state) : null;
    if (again) return reply.code(409).send({ error: again });
    try {
      await stack.adoptDisk(String(req.body?.root ?? ''), String(req.body?.uuid ?? ''));
      return { ok: true };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // The VPN's line asks inside the VPN's container, which can take long or hang while the VPN restarts: the line
  // gets what was last seen (`notKnown`: it is from before), and the answer that comes late is kept for the next look.
  // The VPN's line asks inside the VPN's container, which can take long or hang while the VPN restarts: the line
  // gets what was last seen (`notKnown`: it is from before), and the answer that comes late is kept for the next look.
  // Not kept as a page's answer (engines/kept.ts): a VPN said to be on from an answer of a moment ago, unmarked, is
  // exactly the guess this line must never make while the VPN restarts.
  let lastVpn: Awaited<ReturnType<StackManager['vpnStatus']>> | null = null;
  app.get('/api/vpn/status', async () => {
    const keep = (v: Awaited<ReturnType<StackManager['vpnStatus']>>) => (lastVpn = v);
    const v = await ask.quick('vpn', () => stack.vpnStatus(), keep).then(keep, (err) => {
      if (!(err instanceof EngineSilent) || !lastVpn) throw err;
      return null;
    });
    return v ?? { ...lastVpn!, notKnown: true };
  });

  /** Torrent sites in use and whether each one currently works (Prowlarr backs off after failures). */
  // (A page's answer: a search engine that is silent is the plain 503 within the page's limit, and at once for the
  // looks that follow. The page keeps the list it last drew, or says the engines do not answer.)
  app.get('/api/indexers', async () => {
    const { prowlarr } = stack.engines();
    const q = ask.request();
    const [list, status] = await Promise.all([
      q.quick('search', (ms) => prowlarr.get<{ id: number; name: string; enable: boolean }[]>('/indexer', ms)),
      q.quick('search', (ms) => prowlarr.get<{ indexerId: number; disabledTill?: string; mostRecentFailure?: string }[]>('/indexerstatus', ms)),
    ]);
    const byId = new Map(status.map((x) => [x.indexerId, x]));
    const configured = list.map((i) => {
      const st = byId.get(i.id);
      const disabledTill = st?.disabledTill && Date.parse(st.disabledTill) > Date.now() ? st.disabledTill : null;
      return { name: i.name, enabled: i.enable, ok: i.enable && !disabledTill, disabledTill, lastFailure: st?.mostRecentFailure ?? null };
    });
    const names = new Set(list.map((i) => i.name.toLowerCase()));
    const { PUBLIC_INDEXERS } = await import('../engines/provision.ts');
    const unavailable = PUBLIC_INDEXERS.map((x) => x.definition).filter((d) => !names.has(d.toLowerCase()));
    return { configured, unavailable };
  });

  // Each installed private site's own routes (its account, its searches, its helpers), here where the site's were before
  // the split: the route table is the same.
  for (const site of sites()) await site.routes?.(app, { stack, secrets, settings, state: opts.state, ask });

  /** Everything-in-one health summary for the Home page. */
  app.get('/api/health/summary', async (_req, reply) => {
    if (!opts.state) return [];
    const { buildHealth } = await import('../system/health.ts');
    const all = await buildHealth({ stack, settings, secrets, state: opts.state, page: ask });
    // "A part of this check got no answer" goes in a header, not in the list: a page of the version before, still
    // open over this Core, would print the item's raw name.
    const items = all.filter((i) => i.id !== 'notKnown');
    if (items.length !== all.length) reply.header('x-cineharbor-not-known', 'health');
    // Engines kept stopped on purpose look the same as engines starting ("idle"): say why, so Home does not
    // promise they come back by themselves. New objects: the summary is cached and shared.
    const held = heldReason(stack.holds());
    return held ? items.map((i) => (i.id === 'engines' && i.level !== 'ok' ? { ...i, params: { ...i.params, held } } : i)) : items;
  });

  /** Pause / resume all downloading (seeding continues). */
  app.get('/api/downloads/paused', async () => {
    if (!opts.state) return { paused: false, owner: null };
    const { downloadsPaused, pauseOwner, pauseEndsItself } = await import('../engines/pause.ts');
    const paused = downloadsPaused(opts.state);
    // Who else holds it (Stop everything, the library switch): Home then offers no Resume, and says why -
    // and whether the downloads come back by themselves, or were paused by the owner before it began.
    const owner = paused ? pauseOwner(opts.state) : null;
    // Past its waiting stage Stop everything has stopped the engines too: nothing seeds, and it can no
    // longer be cancelled - Home must not say "seeding continues" then.
    const allStopped = owner === 'stop_everything' && opts.state.get<{ phase?: string }>('quiet.all')?.phase !== 'waiting';
    return { paused, owner, ...(owner ? { endsItself: pauseEndsItself(opts.state) } : {}), ...(allStopped ? { allStopped: true } : {}) };
  });
  app.post<{ Body: { paused: boolean } }>('/api/downloads/paused', async (req, reply) => {
    if (!opts.state) return reply.code(500).send({ error: 'no_state' });
    const { pauseDownloads, resumeDownloads, pauseOwner, pauseEndsItself } = await import('../engines/pause.ts');
    const owner = req.body?.paused ? null : pauseOwner(opts.state);
    // With whether the downloads come back by themselves: the owner who had paused before it began must not be
    // told that they will.
    if (owner) return reply.code(409).send({ error: `paused_by_${owner}`, endsItself: pauseEndsItself(opts.state) });
    // A pause or a resume takes its turn behind the minute guard's round, which can take a while when
    // qBittorrent is slow. The request answers within seconds all the same ("on its way"): away from home a
    // request longer than 100 seconds is cut, and would look like a failure although the work goes on.
    const work = req.body?.paused ? pauseDownloads(stack, opts.state) : resumeDownloads(stack, opts.state, { byOwner: true });
    const { answerSoon } = await import('./soon.ts');
    let n: number | null;
    try {
      const r = await answerSoon(work);
      n = r.done ? r.value : null;
    } catch (err) {
      // Stop everything or the switch took the pause over while this Resume waited its turn: refused there.
      const code = err instanceof Error && /^paused_by_/.test(err.message) ? err.message : null;
      if (code) return reply.code(409).send({ error: code, endsItself: pauseEndsItself(opts.state) });
      throw err;
    }
    return n === null ? { ok: true, paused: !!req.body?.paused, queued: true } : { ok: true, paused: !!req.body?.paused, count: n };
  });

  /** Clear Prowlarr's back-off and retry adding sites that failed before. */
  app.post('/api/indexers/retry', async () => {
    stack.apply();
    return { ok: true };
  });

  /** The VPN's stores (the settings, the keys and the state share one database) and one transaction over them. */
  const vpnStores = () => {
    const { db, state } = opts;
    if (!db || !state) throw new Error('vpn_store_missing');
    return { db, state, read: () => vpnRead({ settings, secrets, state, holds: () => stack.holds() }) };
  };

  /**
   * The VPN form's one request (docs/STATE-MACHINES.md 1.13 I4): the whole choice with its keys (or, from the country
   * picker, a place only), checked, stored together in one transaction, and applied in the same step. A refusal stores
   * nothing at all. `tag`: this request's own; `on`: the tag it was made on (none stored: null).
   */
  app.post<{ Body: unknown }>('/api/vpn/use', async (req, reply) => {
    const { db, state, read } = vpnStores();
    const refuse = (code: number, error: string) => reply.code(code).send({ error });
    const r = useRequest(req.body);
    if (!r) return refuse(400, 'bad_request');
    const answer = () => ({ ok: true as const, ...read() });

    // The start (and the one line in the log), after the write: the wizard on a first install only stores; its
    // engines step starts everything. Asked of the engines' phase in this run of Core: idle means not started.
    const start = async (what: string) => {
      let did: string;
      // A start under way (Core's own start, the engines step) may have read the choice before this one, so it is
      // asked once more (the manager only marks it, and the start that follows reads what is stored). Asked first:
      // whatever the read of the phase then gives, also nothing within its limit (Docker busy with that very start).
      // Asked again after that read (rule 3): a start may have begun meanwhile.
      const phase = r.apply === false && !stack.applying() ? await phaseNow() : 'any';
      if (phase === null && !stack.applying()) did = 'the engines are not started (their state could not be read)';
      else if (phase === 'idle' && !stack.applying()) did = 'the engines are not started (not started in this run of Core: the setup starts them)';
      else {
        stack.apply();
        const held = stack.holds();
        did = held.length ? `the engines are held (${held.join(', ')}) and start when let go` : 'the engines started';
      }
      app.log.info(`VPN choice ${what}; ${did}`);
    };
    // The engines' phase, or null when it cannot be read within 5 seconds (rule 7).
    const phaseNow = async (): Promise<string | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<null>((done) => {
        timer = setTimeout(() => done(null), 5_000);
        timer.unref?.();
      });
      try {
        return await Promise.race([stack.status().then((st) => st.phase, () => null), limit]);
      } finally {
        clearTimeout(timer);
      }
    };
    const taken = async () => {
      const a = answer();
      await start('arrived again (stored before)');
      return a;
    };

    // 1. Already taken: this very request arrived before (a copy the browser sent again, an answer lost).
    if (storedTag(state) === r.tag) return taken();
    // 2. Stale: something was stored since the page read.
    if (storedTag(state) !== r.on) return refuse(409, 'vpn_changed');
    // 3. The choice.
    const choice = r.place ? placeInto(settings.get().vpn, r.place) : chooseVpn(r.vpn!);
    if ('error' in choice) return refuse(400, choice.error);
    const { vpn } = choice;
    const owner = keyForOf(vpn);
    // 4. The keys. Only the chosen provider's own boxes are read; a place keeps the stored key.
    const typed = (k: KeyField) => (r.place ? '' : (r[k]?.trim() ?? ''));
    let keys: Partial<Secrets> | null = null;
    if (vpn.provider === 'none') {
      // No key is read: the stored keys and whose they are stay, for a way back to that provider.
    } else if (vpn.provider === 'other' && typed('wireguardPrivateKey')) {
      const privateKey = readWgKey(typed('wireguardPrivateKey'), 'PrivateKey');
      if (!privateKey) return refuse(400, 'private_key_invalid');
      const psk = typed('wireguardPresharedKey');
      const presharedKey = psk ? readWgKey(psk, 'PresharedKey') : '';
      if (presharedKey === null) return refuse(400, 'preshared_key_invalid');
      // The preshared key and the address belong to this private key: stored with it, or cleared.
      keys = { wireguardPrivateKey: privateKey, wireguardAddresses: typed('wireguardAddresses'), wireguardPresharedKey: presharedKey };
    } else if (vpn.provider === 'other' && (typed('wireguardAddresses') || typed('wireguardPresharedKey'))) {
      return refuse(400, 'key_required');
    } else if (vpn.provider === 'nordvpn' && typed('nordvpnToken')) {
      // 5. NordVPN is asked for the token's key: the route's only wait.
      const token = typed('nordvpnToken');
      let key: string;
      try {
        key = await nordlynxPrivateKey(token);
      } catch (err) {
        // Another copy of this request may have stored it meanwhile: its answer is this one's.
        if (storedTag(state) === r.tag) return taken();
        // Refused only when NordVPN said so; one that did not answer has told nothing about the token.
        const refused = err instanceof Error && err.message === NORDVPN_REFUSED;
        return refused ? refuse(400, 'nordvpn_token_invalid') : refuse(503, 'nordvpn_unreachable');
      }
      // Asked again after the wait (rule 3), in the same step as the write: no await from here to the transaction.
      if (storedTag(state) === r.tag) return taken();
      if (storedTag(state) !== r.on) return refuse(409, 'vpn_changed');
      keys = { nordvpnToken: token, wireguardPrivateKey: key, wireguardAddresses: '', wireguardPresharedKey: '' };
    } else if (whoseKey({ state, secrets }) !== owner || !secrets.get().wireguardPrivateKey) {
      // Keep: only the key stored for this very provider, named for the key stored now.
      return refuse(409, 'key_missing');
    }
    // 6. The write: the choice, its keys and whose they are, and the tag, together or not at all.
    const a = inTransaction(db, () => {
      settings.update({ vpn });
      if (keys && owner) {
        secrets.set(keys);
        // Named for the very key written here, by its fingerprint; the preshared key noted as stored with it, or none.
        nameKeyFor(state, owner, keys.wireguardPrivateKey ?? '');
        notePresharedPair(state, keys);
      }
      setTag(state, r.tag);
      return answer();
    });
    // 7. The start; 8. the answer, as stored by this request.
    await start(`stored: ${owner ?? 'none'}, ${keys ? 'new key' : vpn.provider === 'none' ? 'no key used' : 'stored key kept'}`);
    return a;
  });

  /**
   * Stores VPN credentials for the provider stored now: only a page loaded before POST /api/vpn/use calls it. For
   * NordVPN, validates the token by fetching the NordLynx key. Gives home's tag a new value in the same step, so a
   * request of the new page made before it is stale.
   */
  app.post<{ Body: { nordvpnToken?: string; wireguardPrivateKey?: string; wireguardAddresses?: string; wireguardPresharedKey?: string } }>(
    '/api/vpn/credentials',
    async (req, reply) => {
      const { db, state } = vpnStores();
      const { vpn } = settings.get();
      const body = req.body ?? {};
      // Whose key this is, is never named here: a page from before cannot know what is stored now (another device
      // may have stored another provider since it drew its form), so the key is 'unknown'. Keep and the picker are
      // then refused until the key is typed once in the new form; the engines start with it as that page left them.
      const store = (keys: Partial<Secrets>) =>
        inTransaction(db, () => {
          secrets.set(keys);
          unknownKeyFor(state);
          // The preshared key noted as stored with this private key, or none (a key that came alone clears it).
          notePresharedPair(state, keys);
          newHomeTag(state);
        });
      if (vpn.provider === 'nordvpn') {
        if (!body.nordvpnToken) return reply.code(400).send({ error: 'token_required' });
        const tag = storedTag(state);
        let key: string;
        try {
          key = await nordlynxPrivateKey(body.nordvpnToken);
        } catch {
          return reply.code(400).send({ error: 'nordvpn_token_invalid' });
        }
        // Asking NordVPN takes seconds (rule 3): anything stored meanwhile is newer than this token, which is then
        // not stored.
        if (storedTag(state) !== tag || settings.get().vpn.provider !== 'nordvpn') return reply.code(409).send({ error: 'vpn_changed' });
        store({ nordvpnToken: body.nordvpnToken.trim(), wireguardPrivateKey: key, wireguardAddresses: '', wireguardPresharedKey: '' });
      } else if (vpn.provider === 'other') {
        if (!body.wireguardPrivateKey) return reply.code(400).send({ error: 'key_required' });
        // A key the VPN engine would refuse at start is refused here, where the form can say which box is wrong;
        // nothing is stored then. Keys stored before this check are left as they are.
        const privateKey = readWgKey(body.wireguardPrivateKey, 'PrivateKey');
        if (!privateKey) return reply.code(400).send({ error: 'private_key_invalid' });
        const typedPsk = body.wireguardPresharedKey?.trim() ?? '';
        const presharedKey = typedPsk ? readWgKey(typedPsk, 'PresharedKey') : '';
        if (presharedKey === null) return reply.code(400).send({ error: 'preshared_key_invalid' });
        // The preshared key belongs to this private key: saved with it, or cleared when none comes with it, so
        // one provider's preshared key is never sent with another provider's key.
        store({ wireguardPrivateKey: privateKey, wireguardAddresses: body.wireguardAddresses?.trim(), wireguardPresharedKey: presharedKey });
      } else {
        // "No VPN" or nothing is stored now (another device chose it since that page drew its form): there is no
        // provider to store a key for. An "ok" would make that page say its key was saved, and nothing was.
        return reply.code(409).send({ error: 'vpn_changed' });
      }
      return { ok: true };
    },
  );

  /** NordVPN countries/cities for the server picker. */
  app.get('/api/vpn/locations', async () => {
    const countries = await nordCountries();
    return countries.map((c) => ({ name: c.name, code: c.code, cities: c.cities.map((x) => x.name).sort() })).sort((a, b) => a.name.localeCompare(b.name));
  });

  /** The VPN read: everything the VPN card needs, read in one step. Never a key. */
  app.get('/api/vpn/credentials', async () => vpnStores().read());
}

const KEY_FIELDS = ['nordvpnToken', 'wireguardPrivateKey', 'wireguardAddresses', 'wireguardPresharedKey'] as const;
type KeyField = (typeof KEY_FIELDS)[number];
type UseRequest = { tag: string; on: string | null; vpn?: Record<string, unknown>; place?: Record<string, unknown>; apply?: boolean } & Partial<Record<KeyField, string>>;

/** The body of POST /api/vpn/use when it has the request's shape (a tag, the tag it was made on, a choice or a place), or null. */
function useRequest(body: unknown): UseRequest | null {
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(body) || !isTag(body.tag) || !(body.on === null || isTag(body.on))) return null;
  if ((body.vpn === undefined) === (body.place === undefined)) return null;
  if (body.vpn !== undefined && !isObject(body.vpn)) return null;
  if (body.place !== undefined && !isObject(body.place)) return null;
  if (KEY_FIELDS.some((k) => body[k] !== undefined && typeof body[k] !== 'string')) return null;
  if (body.apply !== undefined && typeof body.apply !== 'boolean') return null;
  return body as UseRequest;
}


/** Why the engines are held, in the words Home knows: "Stop everything", a disconnected library disk, a library switch. */
export function heldReason(holds: string[]): 'stop_everything' | 'disk' | 'switch' | 'other' | null {
  if (!holds.length) return null;
  if (holds.includes('stop_everything')) return 'stop_everything';
  if (holds.some((h) => h.startsWith('disk_disconnected:'))) return 'disk';
  if (holds.includes('library_switch')) return 'switch';
  return 'other';
}
