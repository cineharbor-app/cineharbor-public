/**
 * Following TVs that play something nobody follows (after a restart, or started on the TV itself).
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { PlexClient } from '../plex/plex.ts';
import { displayName, sameModel, shortPlayerName, tvRecords, tvViews, type Player } from './records.ts';
import { resolvePlayerTv } from './identify.ts';
import { clearTurnedOff, isFollowing, pendingResume, relayProgress, savePendingResume, userControlled } from './relay.ts';
import { HttpError } from '../engines/http.ts';
import { endHold, heldBack, refusedWatcher } from './playerpoll.ts';
import { learnAv1 } from './av1lesson.ts';

/**
 * Every 30 s: a TV playing something nobody is following (CineHarbor restarted, e.g. after an update,
 * or playback started in a way the TV does not report to Plex) gets its progress followed again.
 * Titles Plex already sees as playing are left alone (the TV reports those itself).
 * One round at a time: a round still waiting for Plex (each question can take 8 s) keeps the next from starting,
 * but not for ever: one that has not ended after `stuckMs` no longer does (said once in the log).
 */
export function startTvWatcher(plexOf: () => PlexClient | null, state: StateStore, log: (m: string) => void = () => {}, everyMs = 30_000, firstMs = 15_000, stuckMs = 90_000) {
  /** The round that is out, and since when. */
  let running: { since: number } | null = null;
  let saidStuck = false;
  const tick = async () => {
    const plex = plexOf();
    if (!plex) return;
    if (running) {
      if (Date.now() - running.since < stuckMs) return;
      if (!saidStuck) log(`Watch on TV: a look at the players did not end in ${Math.round(stuckMs / 1000)} s`);
      saidStuck = true;
    }
    const mine = (running = { since: Date.now() });
    try {
      await watchRound(plex, state, log);
    } finally {
      // Whatever the round threw. (A stuck round that ends late leaves the newer one's mark alone.)
      if (running === mine) running = null;
    }
  };
  const id = setInterval(() => void tick().catch(() => {}), everyMs);
  const first = setTimeout(() => void tick().catch(() => {}), firstMs);
  return () => {
    clearInterval(id);
    clearTimeout(first);
  };
}

/**
 * One round of the watcher: every listed player nobody follows is asked what it plays, as ever, except one Plex
 * answered 500 for a while ago (tv/playerpoll.ts): a TV that is off is asked after 5 minutes, then 15, then once an
 * hour, not every 30 s. A relay's or a play's own questions are never held back.
 */
export async function watchRound(plex: PlexClient, state: StateStore, log: (m: string) => void = () => {}, now: () => number = Date.now) {
  const players = await plex.players().catch(() => [] as Player[]);
  if (!players.length) return;
  const sess = await plex.raw<{ MediaContainer: { Metadata?: { ratingKey?: string; Player?: { machineIdentifier?: string } }[] } }>('/status/sessions').catch(() => null);
  // AV1 on the TVs (tv/av1lesson.ts): learns from this same read of the sessions. It asks Plex nothing.
  learnAv1(state, sess, now(), log);
  // Reports the TV sends itself. Not our own (cineharbor-tv-…): those stay listed a while after a
  // restart, but nobody is passing the progress on any more.
  const reported = new Set((sess?.MediaContainer.Metadata ?? []).filter((m) => !m.Player?.machineIdentifier?.startsWith('cineharbor-tv-')).map((m) => m.ratingKey));
  // A player the sessions show playing (Core's own entry stands for its player) is no longer left alone. Sessions
  // that could not be read say nothing.
  for (const m of sess?.MediaContainer?.Metadata ?? []) {
    const id = m.Player?.machineIdentifier?.replace(/^cineharbor-tv-/, '');
    if (id) endHold(id);
  }
  // Same-model TVs: make sure each listed player is linked to the TV that really shows it.
  for (const p of players) {
    const all = tvRecords(state);
    const mine = all.filter((t) => t.playerId === p.id);
    const unsure = mine.length ? mine.some((t) => sameModel(t, all).length) : /lg/i.test(`${p.product} ${p.name}`) && all.some((t) => t.clientKey && !t.playerId);
    if (unsure) await resolvePlayerTv(state, p.id, false, false, plex).catch(() => null);
  }
  const views = tvViews(state, players);
  for (const p of players) {
    if (isFollowing(p.id)) continue;
    // Plex answered 500 for it a while ago (a TV that is off): left alone for now.
    if (heldBack(p.id, now())) continue;
    const tl = await plex.playerTimeline(p.id).then(
      (x) => {
        endHold(p.id);
        return x;
      },
      (err) => {
        if (err instanceof HttpError && err.status === 500) refusedWatcher(p.id, now());
        return null;
      },
    );
    // A TV turned off from the controls that answers and plays again is shown again.
    if (tl && tl.state !== 'stopped') clearTurnedOff(p.id);
    if (!tl || tl.state === 'stopped' || reported.has(tl.ratingKey)) continue;
    // A title removed with its files while it played there: never followed again (nothing reports it to Plex).
    const { isLeftOut } = await import('./remote.ts');
    if (isLeftOut(p.id, tl.ratingKey)) continue;
    // A play from CineHarbor may have started following it meanwhile (with the saved position to
    // jump to): never replace that with a plain follow.
    if (isFollowing(p.id)) continue;
    const tv = tvRecords(state).find((t) => t.playerId === p.id);
    const name = tv ? displayName(tv) : (views.find((v) => v.id === `plex:${p.id}`)?.name ?? shortPlayerName(p.name));
    // It was still being brought to its saved position (Core restarted on the way, a few minutes ago at
    // most): carry that on, rather than follow it from near the beginning and save that over the real
    // place. Already there (or past it): nothing to carry on.
    const target = pendingResume(state, p.id, tl.ratingKey);
    const resume = target != null && tl.time < target - 60_000 ? { ratingKey: tl.ratingKey, offset: target } : undefined;
    if (target != null && !resume) savePendingResume(state, p.id, null);
    log(`Watch on TV: ${name} is playing — following its progress again${resume ? ` and still bringing it to ${Math.floor(resume.offset / 60_000)} min` : ''}`);
    relayProgress(plex, p.id, name, log, 5_000, resume, { state, viewId: tv ? `lg:${tv.id}` : `plex:${p.id}` });
    // Paused now (by the viewer, or by the jump before the restart): moved to its place, not started.
    if (resume && tl.state === 'paused') userControlled(p.id, 'pause');
    const { logStarted } = await import('../plex/history.ts');
    await logStarted(plex, state, tl.ratingKey, name).catch(() => {});
  }
}
