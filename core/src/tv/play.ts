/**
 * Playing a title on a TV: subtitles, the saved position, turning the TV on and opening Plex when needed.
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { PlexClient, SubtitleMemory } from '../plex/plex.ts';
import { pickTracks } from '../plex/sound.ts';
import { discoverPlexPlayers, LgTv, PLEX_APP_ID, wakeOnLan } from './lg.ts';
import { LG_SEARCH_MS, lgFindAgain, openLg } from './lgaddress.ts';

/** How long after the wake the second search for a TV that may have come up at a new address is made. */
export const AFTER_WAKE_MS = 12_000;
import { HttpError } from '../engines/http.ts';
import { displayName, linkPlayer, matchPlayer, sameModel, shortPlayerName, tvRecords, type Player } from './records.ts';
import { foregroundApp, placedByAddress, resolvePlayerTv } from './identify.ts';
import { lanAddress, macEthernetAddress } from './network.ts';
import { isFollowing, playingNow, relayProgress, savePendingResume, stopRelay } from './relay.ts';
import { playSent } from './playerpoll.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Plays a library item on a TV. Plex already open there: straight away. Otherwise (paired LG TV):
 * turn it on, open Plex, wait for Plex to show up as a player, then play.
 */
/** How a play ended: the TV's name, whether it had to be turned on, and the Plex player it went to (for Undo). */
export type PlayDone = { name: string; woke: boolean; player?: string };
const inFlight = new Map<string, { ratingKey: string; fromStart: boolean; p: Promise<PlayDone>; long: Promise<void>; fixing: Promise<void>; signal?: boolean }>();
/**
 * The latest play asked for each TV. An earlier one still on its way (turning the TV on, waiting for
 * Plex) gives up before sending anything: the last tap wins, not the last command to arrive.
 */
const latest = new Map<string, { ratingKey: string; undone?: true }>();

/**
 * The owner's Undo (tv/undo.ts) for this play while it is still on its way: it sends nothing more (no title, no
 * "open Plex"), and ends `undone`. False when this job is not the one on its way to that TV (ended, or replaced).
 */
export function undoPlay(viewId: string, job: Promise<unknown>): boolean {
  if (inFlight.get(viewId)?.p !== job) return false;
  latest.set(viewId, { ratingKey: '', undone: true });
  return true;
}
/**
 * Plays a library item on a TV. A second tap for the same TV and title while the first is still
 * turning it on joins the first (two at once would fight over the TV).
 */
/**
 * `fromStart`: the owner chose "From the start" where Plex has a position (the watch sheet's switch). `signal`: once
 * aborted the play sends nothing more (the self-test's start past its limit: a TV still waking must not get the film
 * later); it ends as `superseded`. Never joined to another play on its way, nor joined by one.
 */
export function playOnTv(state: StateStore, plex: PlexClient, viewId: string, ratingKey: string, serverId: string, log: (m: string) => void = () => {}, opts: { fromStart?: boolean; signal?: AbortSignal; subtitles?: (s: SubtitlesStep) => void } = {}): Promise<PlayDone> {
  const busy = inFlight.get(viewId);
  // The same title on its way (a second tap, another device): joined. Not when it was asked from the start and the
  // one on its way was not (or the other way round): that would drop the owner's choice in silence; it takes over.
  if (busy && busy.ratingKey === ratingKey && busy.fromStart === !!opts.fromStart && !opts.signal && !busy.signal) {
    log('Watch on TV: already on its way to this TV — waiting for it');
    return busy.p;
  }
  const token = { ratingKey };
  latest.set(viewId, token);
  let turning = () => {};
  const long = new Promise<void>((r) => (turning = r));
  let fixingNow = () => {};
  const fixing = new Promise<void>((r) => (fixingNow = r));
  const subtitles = (x: SubtitlesStep) => {
    if (x === 'fixing') fixingNow();
    opts.subtitles?.(x);
  };
  const p = playOnTvNow(state, plex, viewId, ratingKey, serverId, log, () => latest.get(viewId) === token && !opts.signal?.aborted, () => turning(), !!opts.fromStart, subtitles)
    .catch((err: unknown) => {
      // Stopped by the owner's Undo on its way: said as that, not as another title chosen.
      if (err instanceof Error && err.message === 'superseded' && latest.get(viewId)?.undone) throw new Error('undone');
      // Replaced by a newer play of this same title (asked again, "From the start"): said so, not "another title".
      if (err instanceof Error && err.message === 'superseded' && latest.get(viewId)?.ratingKey === ratingKey) throw new Error('asked_again');
      throw err;
    })
    .finally(() => {
    if (inFlight.get(viewId)?.p === p) inFlight.delete(viewId);
  });
  inFlight.set(viewId, { ratingKey, fromStart: !!opts.fromStart, p, long, fixing, ...(opts.signal ? { signal: true } : {}) });
  return p;
}

/**
 * Resolves when this play (the one `playOnTv` returned for this TV) starts turning the TV on: from then on it
 * takes up to two and a half minutes, and the request that asked for it need not stay open to learn that.
 * Never resolves for a play that goes straight to an open player, or that is not the one on its way.
 */
export function turningOn(viewId: string, job: Promise<unknown>): Promise<void> {
  const busy = inFlight.get(viewId);
  return busy && busy.p === job ? busy.long : new Promise<void>(() => {});
}

/**
 * Resolves when this play starts waiting for Plex to fix the title's subtitles (a choice pointing at a file that is
 * gone, docs 8.20, up to 30 s): the request need not stay open for that, and the page says why it waits.
 */
export function fixingSubtitles(viewId: string, job: Promise<unknown>): Promise<void> {
  const busy = inFlight.get(viewId);
  return busy && busy.p === job ? busy.fixing : new Promise<void>(() => {});
}

/** The subtitles' part of a play, for the page: Plex is fixing them; done; or this play goes with none (`off`). */
export type SubtitlesStep = 'fixing' | 'done' | 'off';

async function playOnTvNow(state: StateStore, plex: PlexClient, viewId: string, ratingKey: string, serverId: string, log: (m: string) => void = () => {}, current: () => boolean = () => true, turningOn: () => void = () => {}, fromStart = false, subtitles: (s: SubtitlesStep) => void = () => {}): Promise<PlayDone> {
  // Subtitles: Hebrew if there are any, else English (kept by Plex for this item). With the switch in Settings on,
  // the sound too: English when the file would start in another language (plex/sound.ts). Neither can fail the play.
  let waited = false;
  const { subs, sound, mended } = await pickTracks(plex, state, ratingKey, subtitleMemory(state), {
    log: (m) => log(`Watch on TV: ${m}`),
    onWait: () => {
      waited = true;
      subtitles('fixing');
    },
  });
  if (mended === 'played_without') subtitles('off');
  else if (waited) subtitles('done');
  if (subs) log(`Watch on TV: ${subs.lang === 'he' ? 'Hebrew' : 'English'} subtitles selected (${subs.embedded ? 'built into the file' : 'external file'})`);
  if (sound) log(`Watch on TV: English sound selected (the file would have started in ${sound})`);
  // Continue where it was stopped (on any device), like Plex does itself.
  // Opened for a moment before (under 2 minutes): start from the beginning, like a new title — no
  // pause-and-jump for a minute that does not matter.
  // "From the start", chosen by the owner: the position Plex keeps is not asked for.
  const saved = fromStart ? 0 : await plex.resumeOffset(ratingKey).catch(() => 0);
  const offset = saved >= 120_000 ? saved : 0;
  if (fromStart) log('Watch on TV: from the start, as asked');
  if (offset) log(`Watch on TV: resuming at ${Math.floor(offset / 60_000)} min`);
  const tvName = (() => {
    const t = tvRecords(state).find((x) => `lg:${x.id}` === viewId);
    return t ? displayName(t) : null;
  })();
  const play = async (p: Player, timeoutMs = 15_000) => {
    // Another title was asked for this TV since: this one sends nothing.
    if (!current()) throw new Error('superseded');
    // Already playing this very title there (a second tap, a retry): sending it again would restart it.
    if (await playingNow(plex, p.id, ratingKey, 1, 0)) {
      if (!current()) throw new Error('superseded');
      if (!fromStart) {
        log(`Watch on TV: ${shortPlayerName(p.name)} is already playing it — not restarted`);
        if (!isFollowing(p.id)) relayProgress(plex, p.id, tvName ?? shortPlayerName(p.name), log, 5_000, { ratingKey, offset }, { state, viewId });
        return;
      }
      // "From the start" for the title it already plays: taken back to 0 where it is. The follower first, and its
      // saved position: one still on its way to the old position would take it back there.
      stopRelay(p.id);
      savePendingResume(state, p.id, null);
      const jumped = await plex.playerCommand(p.id, '/player/playback/seekTo?offset=0&type=video').then(
        () => true,
        () => false,
      );
      // Another title tapped for this TV while the jump was out: that play owns the TV and its follower now.
      if (!current()) throw new Error('superseded');
      if (jumped) {
        log(`Watch on TV: ${shortPlayerName(p.name)} is already playing it — taken back to the start`);
        if (!isFollowing(p.id)) relayProgress(plex, p.id, tvName ?? shortPlayerName(p.name), log, 5_000, { ratingKey, offset: 0 }, { state, viewId });
        return;
      }
      // The TV did not take the jump: the title is sent again, from 0 (below, which asks current() again before it).
      log(`Watch on TV: ${shortPlayerName(p.name)} did not go back to the start — sending it again`);
    }
    // The server address the TV itself uses (Plex lists the player there). Remembered, because a TV
    // that is just waking up is listed without it — and this Mac's other addresses may not be
    // reachable from the TV ("error loading items into the play queue").
    const seen = p.address && !/^127\./.test(p.address) ? p.address : null;
    const addrs = state.get<Record<string, string>>('tv.serverAddresses') ?? {};
    if (seen && addrs[p.id] !== seen) state.set('tv.serverAddresses', { ...addrs, [p.id]: seen });
    // The Mac's wired (Ethernet) address first: steadier than Wi-Fi for 4K.
    const address = (await macEthernetAddress()) ?? seen ?? addrs[p.id] ?? lanAddress();
    if (!address) throw new Error('no_lan_address');
    // Asked again after the waits above: a newer tap for this TV may have sent its title meanwhile.
    if (!current()) throw new Error('superseded');
    // Follow the TV from the moment the command goes out (it starts at 0 whatever it is told, and
    // usually never answers the command): pause + jump to the saved position within about a second.
    // It also reports progress to Plex, which the TV does not do when started this way.
    const mine = relayProgress(plex, p.id, tvName ?? shortPlayerName(p.name), log, 5_000, { ratingKey, offset }, { state, viewId });
    // A play goes out to it: the watcher, if it was leaving this player alone after a 500, asks about it again.
    playSent(p.id);
    try {
      await plex.playOn(p.id, ratingKey, { id: serverId, address, port: 32400 }, timeoutMs, offset);
    } catch (err) {
      // Plex could not reach the player at all (500: the TV is off or asleep while Plex still lists
      // it): nothing is playing there — go straight on to turning it on, without the 15 s check.
      if (err instanceof HttpError && err.status === 500) {
        stopRelay(p.id, mine);
        throw err;
      }
      // Sending it again would restart it from the top: first look at what it is playing.
      if (!(await playingNow(plex, p.id, ratingKey))) {
        stopRelay(p.id, mine);
        throw err;
      }
      log(`Watch on TV: ${shortPlayerName(p.name)} did not answer, but is playing it — OK`);
    }
    const { logStarted } = await import('../plex/history.ts');
    await logStarted(plex, state, ratingKey, tvName ?? shortPlayerName(p.name)).catch(() => {});
  };
  let players = await plex.players().catch(() => [] as Player[]);
  if (viewId.startsWith('plex:')) {
    const p = players.find((x) => x.id === viewId.slice(5));
    if (!p) throw new Error('player_gone');
    await play(p);
    return { name: p.name, woke: false, player: p.id };
  }
  const list = tvRecords(state);
  const tv = list.find((t) => `lg:${t.id}` === viewId);
  if (!tv) throw new Error('tv_unknown');
  const name = displayName(tv);
  let open = matchPlayer(tv, players, new Set(), list);
  // Players found to be another TV's: never taken as this TV's while it wakes up below.
  const notMine = new Set<string>();
  // A same-model TV's player may be linked here by mistake: check whose it really is.
  if (open && sameModel(tv, list).length) {
    const owner = await resolvePlayerTv(state, open.id, true, false, plex);
    if (owner && owner.id !== tv.id) {
      log(`Watch on TV: the open Plex player belongs to ${displayName(owner)}, not ${name}`);
      // Only an address (it streams or answers from the other TV) proves it. "Only the twin shows Plex"
      // is always so while this TV is off: then the strict check below decides if the link comes back.
      if (placedByAddress(open.id)) notMine.add(open.id);
      open = null;
    }
  }
  // Plex keeps listing a TV for a while after it was turned off. A quick question (about a second)
  // tells: Plex cannot reach it (500) — turn it on right away instead of waiting for the play to fail.
  if (open && tv.clientKey) {
    const reachable = await plex.playerTimeline(open.id).then(
      () => true,
      (e) => !(e instanceof HttpError && e.status === 500),
    );
    if (!reachable) {
      log(`Watch on TV: ${name} is listed by Plex but does not answer (off) — turning it on`);
      open = null;
    }
  }
  if (open) {
    try {
      // Short wait: a TV in standby never answers, and the page is waiting for the result.
      await play(open, tv.clientKey ? 7000 : 15_000);
      return { name, woke: false, player: open.id };
    } catch (err) {
      // Plex can still list a TV that went to standby: no answer. Turn it on and open Plex instead.
      // (Not when a newer tap took over: that one is playing there.)
      if (!tv.clientKey || !current()) throw err;
      log(`Watch on TV: ${name} did not answer (${err instanceof Error ? err.message : err}) — turning it on`);
    }
  }
  if (!tv.clientKey) throw new Error('tv_not_paired');
  // From here on it takes long (up to 35 s to reach the TV, up to 2 minutes for Plex to show up): said now.
  turningOn();
  const before = new Set(players.map((p) => p.id));
  if (tv.macs?.length) for (const mac of tv.macs) await wakeOnLan(mac, tv.ip).catch(() => {});
  // The TV takes a few seconds to wake up and accept a connection.
  // Where it is reached: its saved address (never a stale one, and never waiting on "allow?" there), or a new one a
  // search finds it at (the router gave it another), with that record's own key.
  let at = tv;
  let c: LgTv;
  const wokeAt = Date.now();
  const deadline = wokeAt + 35_000;
  let searches = 0;
  for (;;) {
    // Undone (or another title asked) while the TV wakes: nothing more is sent to it.
    if (!current()) throw new Error('superseded');
    try {
      const r = await openLg(at, 14_000, { search: false, registerMs: 10_000 });
      c = r.c;
      at = r.tv;
      break;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`tv_off: ${err instanceof Error ? err.message : err}`);
      // Not reached, or another TV at its address: a search, right after the wake (it may be on, elsewhere), and once
      // more a while after it, past the quiet time between searches (a TV that woke may only then answer, elsewhere).
      const lookNow = searches === 0 || (searches === 1 && Date.now() - wokeAt >= AFTER_WAKE_MS);
      if (lookNow && /tv_unreachable|tv_pairing_refused/.test(String(err))) {
        searches++;
        const moved = await lgFindAgain(at, LG_SEARCH_MS, { force: searches === 2 });
        if (moved) {
          at = moved;
          log(`Watch on TV: ${name} was not at its saved address; found at a new one`);
          continue;
        }
      }
      await sleep(3000);
    }
  }
  try {
    // Read again after the wake (rule 3): Plex is opened only for a play still wanted.
    if (!current()) throw new Error('superseded');
    await c.launchPlex();
    log(`Watch on TV: opened Plex on ${name}`);
  } finally {
    c.close();
  }
  // Wait for Plex on the TV to register as a player (a TV that was fully off can take up to 2 minutes).
  const until = Date.now() + 120_000;
  let checkedAt = Date.now();
  // A player came up that could have been this TV's, but it could not be told for sure: say so at the end.
  let unsure = false;
  while (Date.now() < until) {
    await sleep(2500);
    // Another title asked for this TV meanwhile: that play turns it on; this one stops.
    if (!current()) throw new Error('superseded');
    // A TV that is still waking up can take the "open Plex" and not open it: every 20 s, look what it
    // shows, and open Plex again if it is not there.
    if (Date.now() - checkedAt > 20_000) {
      checkedAt = Date.now();
      const app = await foregroundApp(tv, state).catch(() => null);
      if (app !== PLEX_APP_ID) {
        let again: LgTv | null = null;
        try {
          again = (await openLg(at, 12_000, { search: false, registerMs: 8000 })).c;
          await again.launchPlex();
          log(`Watch on TV: Plex was not open on ${name} (${app ?? 'no answer'}) — opened it again`);
        } catch {
          /* still waking up: next round */
        } finally {
          again?.close();
        }
      }
    }
    players = await plex.players().catch(() => []);
    // Read the TV list again each round: the check above, or the watcher, may have moved a link since.
    const all = tvRecords(state);
    const cur = all.find((t) => t.id === tv.id) ?? tv;
    const twins = sameModel(cur, all);
    // Just opened Plex on this TV: a player that was not listed before is its own. (A remembered link
    // is trusted only for a TV with no same-model twin.)
    let p: Player | null = null;
    // Surest: the Plex player that answers from this TV's address.
    const byIp = await discoverPlexPlayers().catch(() => new Map<string, string>());
    // Not at a stale address: that one is another TV's now (tv/lgaddress.ts).
    const atTv = cur.ipStale ? undefined : [...byIp].find(([, addr]) => addr === cur.ip)?.[0];
    if (atTv) p = players.find((x) => x.id === atTv) ?? null;
    // Another TV's player — linked to it, answering from its address, or found to be its above — is
    // never this TV's, however new it is in the list.
    const othersOwn = (id: string) => notMine.has(id) || all.some((t) => t.id !== tv.id && (t.playerId === id || (!t.ipStale && t.ip === byIp.get(id))));
    const twinShowsPlex = async () => (await Promise.all(twins.map((t) => foregroundApp(t)))).some((a) => a === PLEX_APP_ID);
    const fresh = players.filter((x) => !before.has(x.id) && /lg/i.test(`${x.product} ${x.name}`) && !othersOwn(x.id));
    if (!p && fresh.length === 1) p = fresh[0];
    // A same-model twin: the remembered link only once the TVs themselves confirm it (below).
    if (!p && !twins.length) {
      const m = matchPlayer(cur, players, new Set(), all);
      if (m && !notMine.has(m.id)) p = m;
    }
    if (!p && cur.playerId && twins.length && !notMine.has(cur.playerId)) {
      const mine = players.find((x) => x.id === cur.playerId);
      if (mine && (await resolvePlayerTv(state, mine.id, true, true, plex))?.id === tv.id) p = mine;
      else if (mine) unsure = true;
    }
    if (!p) {
      // One LG player no other TV owns, while no same-model twin shows Plex: it is this TV's.
      const free = players.filter((x) => /lg/i.test(`${x.product} ${x.name}`) && !othersOwn(x.id));
      if (free.length === 1) {
        if (!(await twinShowsPlex())) p = free[0];
        else unsure = true;
      }
    }
    if (p) {
      linkPlayer(state, tv.id, p.id);
      await sleep(1500); // Plex just started: give it a moment before the first command
      try {
        await play(p);
        return { name, woke: true, player: p.id };
      } catch (err) {
        if (!current()) throw err; // another title was asked for this TV: stop here
        // Still the old listing, or Plex not ready yet: try again until the time is up.
        log(`Watch on TV: ${name} not ready yet (${err instanceof Error ? err.message : err})`);
      }
    }
  }
  {
    const all = tvRecords(state);
    const lg = players.filter((x) => /lg/i.test(`${x.product} ${x.name}`));
    log(`Watch on TV: ${name}: Plex did not show up as this TV's player — LG players listed: ${lg.map((x) => `${x.id.slice(0, 8)}${all.find((t) => t.playerId === x.id) ? ` (${displayName(all.find((t) => t.playerId === x.id)!)})` : ' (no TV)'}`).join(', ') || 'none'}`);
  }
  // Never a guess: a title sent to the wrong TV interrupts whoever watches there.
  if (unsure) throw new Error('tv_player_unsure');
  throw new Error('plex_did_not_start');
}

/** What subtitle track we picked per Plex file, so the viewer's own later choice is never overridden. */
export function subtitleMemory(state: StateStore): SubtitleMemory {
  const KEY = 'plex.subsPicked';
  return {
    get: (partId) => state.get<Record<string, number>>(KEY)?.[String(partId)] ?? null,
    set: (partId, streamId) => {
      const all = { ...(state.get<Record<string, number>>(KEY) ?? {}), [String(partId)]: streamId };
      const keys = Object.keys(all);
      for (const k of keys.slice(0, Math.max(0, keys.length - 3000))) delete all[k];
      state.set(KEY, all);
    },
  };
}

