/**
 * Which TV a Plex player is — asking the TVs themselves when their players cannot be told apart (same model).
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { PlexClient } from '../plex/plex.ts';
import { discoverPlexPlayers, type LgTv, PLEX_APP_ID } from './lg.ts';
import { openLg } from './lgaddress.ts';
import { linkPlayer, sameModel, save, tvRecords, vague, type TvRecord } from './records.ts';

/** Which app the TV shows now (null: off or not answering). */
export async function foregroundApp(tv: TvRecord, state?: StateStore): Promise<string | null> {
  if (!tv.clientKey) return null;
  let c: LgTv | null = null;
  try {
    // At its saved address, else at a new one a search finds (tv/lgaddress.ts): a TV that moved is still asked.
    c = (await openLg(tv, 9000, { registerMs: 4000 })).c;
    // A TV that was just turned off can still answer (quick start) and name its last app: only a TV
    // that is really on counts.
    const power = await c.request<{ state?: string }>('ssap://com.webos.service.tvpower/power/getPowerState', {}, 3000).catch(() => null);
    if (power?.state && !/^active$/i.test(power.state)) return null;
    const r = await c.request<{ appId?: string }>('ssap://com.webos.applicationManager/getForegroundAppInfo', {}, 3000);
    if (vague(tv.model) && state) {
      // Only "LG Smart TV" known so far: learn the real model (for telling the TVs apart).
      const model = await c.model().catch(() => undefined);
      if (model && !vague(model)) {
        const list = tvRecords(state);
        const t = list.find((x) => x.id === tv.id);
        if (t) (t.model = model), save(state, list);
      }
    }
    return r.appId ?? null;
  } catch {
    return null;
  } finally {
    c?.close();
  }
}

const resolved = new Map<string, { tvId: string | null; at: number; confirmed?: boolean; byAddress?: boolean }>();
/**
 * The last answer for this player came from where it is seen on the network (its TV's address), not
 * from which TV shows Plex. Only that is proof the player is not another TV's.
 */
export function placedByAddress(playerId: string): boolean {
  return resolved.get(playerId)?.byAddress === true;
}
/**
 * The TV a Plex player belongs to. Usually the remembered link; but TVs of the same model cannot be
 * told apart by their Plex player, so then the TVs themselves are asked which one shows Plex right
 * now (one that is off cannot be the one playing). Remembered for 2 minutes.
 */
export async function resolvePlayerTv(state: StateStore, playerId: string, fresh = false, strict = false, plex?: PlexClient | null): Promise<TvRecord | null> {
  const list = tvRecords(state);
  const linked = list.filter((t) => t.playerId === playerId);
  const ambiguous = linked.length !== 1 || sameModel(linked[0], list).length > 0;
  if (!ambiguous) return linked[0];
  const c = resolved.get(playerId);
  if (c && !fresh && strict) return c.confirmed ? (list.find((t) => t.id === c.tvId) ?? null) : null;
  if (c && !fresh && Date.now() - c.at < 120_000) return list.find((t) => t.id === c.tvId) ?? linked[0] ?? null;
  // Best: the address the player is seen at — streaming from Plex right now (Plex's sessions), or
  // answering on the network itself — is the address of its TV.
  let ip: string | undefined;
  if (plex) {
    type S = { Player?: { machineIdentifier?: string; address?: string } };
    const sess = await plex.raw<{ MediaContainer: { Metadata?: S[] } }>('/status/sessions').catch(() => null);
    ip = (sess?.MediaContainer.Metadata ?? []).find((m) => m.Player?.machineIdentifier === playerId)?.Player?.address;
  }
  // A stale address is another TV's now (tv/lgaddress.ts): never matched; and two records on one address tell nothing.
  const atIp = (a?: string) => (a ? list.filter((t) => t.ip === a && !t.ipStale) : []);
  if (!ip || !atIp(ip).length) ip = (await discoverPlexPlayers().catch(() => new Map<string, string>())).get(playerId);
  const owner = atIp(ip).length === 1 ? atIp(ip)[0] : undefined;
  if (owner) {
    linkPlayer(state, owner.id, playerId);
    resolved.set(playerId, { tvId: owner.id, at: Date.now(), confirmed: true, byAddress: true });
    return owner;
  }
  const cands = [...new Map([...linked, ...linked.flatMap((t) => sameModel(t, list))].map((t) => [t.id, t])).values()].filter((t) => t.clientKey);
  if (!linked.length) {
    // Only an LG TV's own Plex app can be one of these TVs: a phone or a browser playing while a TV
    // shows the Plex menu is not that TV. Not known what it is (Plex did not answer): no link.
    const all = plex ? await plex.players().catch(() => null) : null;
    const p = all?.find((x) => x.id === playerId);
    if (!p || !/lg/i.test(`${p.product} ${p.name}`)) {
      if (all) resolved.set(playerId, { tvId: null, at: Date.now() });
      return null;
    }
    // Not linked to any TV yet: if exactly one of the TVs without a player shows Plex now, it is that one.
    const free = list.filter((t) => t.clientKey && !t.playerId);
    const showingFree = (await Promise.all(free.map(async (t) => ((await foregroundApp(t, state)) === PLEX_APP_ID ? t : null)))).filter((t): t is TvRecord => !!t);
    if (showingFree.length === 1) {
      linkPlayer(state, showingFree[0].id, playerId);
      resolved.set(playerId, { tvId: showingFree[0].id, at: Date.now(), confirmed: true });
      return showingFree[0];
    }
    resolved.set(playerId, { tvId: null, at: Date.now() });
    return null;
  }

  // A TV whose own, other player Plex lists right now is not this player's TV. Plex keeps listing a TV
  // for a while after it was turned off: "only its twin shows Plex" is then no proof that a player of
  // the TV that is off is the twin's (moving it would cross the two TVs' links).
  const listed = plex ? await plex.players().catch(() => null) : null;
  const hasOwnListed = (t: TvRecord) => !!t.playerId && t.playerId !== playerId && !!listed?.some((x) => x.id === t.playerId);
  const showing = (await Promise.all(cands.filter((t) => !hasOwnListed(t)).map(async (t) => ((await foregroundApp(t, state)) === PLEX_APP_ID ? t : null)))).filter((t): t is TvRecord => !!t);
  if (showing.length === 1) {
    linkPlayer(state, showing[0].id, playerId);
    resolved.set(playerId, { tvId: showing[0].id, at: Date.now(), confirmed: true });
    return showing[0];
  }
  resolved.set(playerId, { tvId: linked[0]?.id ?? null, at: Date.now() });
  return strict ? null : (linked[0] ?? null);
}

