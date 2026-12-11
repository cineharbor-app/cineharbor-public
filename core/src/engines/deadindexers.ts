import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { siteDefinition } from '../sites/index.ts';

/**
 * Public torrent sites that have failed for a week (blocked, closed, behind a wall) only slow every
 * search down. They are switched off, remembered, and switched back on a week later for a retry.
 * Private trackers (an installed private site's, or any Prowlarr calls private) are never touched here.
 */

const WEEK = 7 * 86_400_000;

export function startDeadIndexerCleaner(stack: StackManager, state: StateStore, log: (m: string) => void, { intervalMs = 6 * 3_600_000 } = {}) {
  const run = async () => {
    if ((await stack.status()).phase !== 'ready') return;
    const p = stack.engines().prowlarr;
    const [list, status] = await Promise.all([
      p.get<({ id: number; name: string; enable: boolean; definitionName?: string; privacy?: string } & Record<string, unknown>)[]>('/indexer'),
      p.get<{ indexerId: number; initialFailure?: string; mostRecentFailure?: string; disabledTill?: string }[]>('/indexerstatus').catch(() => []),
    ]);
    const off = state.get<{ id: number; name: string; at: number }[]>('indexers.autoOff') ?? [];
    const save = (k: typeof off) => {
      state.set('indexers.autoOff', k);
      state.set('indexers.autoDisabled', k.map((x) => x.name));
    };
    const now = Date.now();
    // Retry the ones switched off a week ago. One that Prowlarr did not switch on stays listed (it is still
    // off) and is tried again next run; one no longer in Prowlarr at all has nothing left to switch on.
    const back = new Set<number>();
    for (const o of off.filter((x) => now - x.at > WEEK)) {
      // (An empty list tells nothing about one site: Prowlarr with no sites at all is not what was asked.)
      if (list.length && !list.some((i) => i.id === o.id)) {
        back.add(o.id);
        continue;
      }
      const full = await p.get<Record<string, unknown>>(`/indexer/${o.id}`).catch(() => null);
      if (!full || !(await p.put(`/indexer/${o.id}?forceSave=true`, { ...full, enable: true }, 60_000).then(() => true, () => false))) continue;
      back.add(o.id);
      log(`Torrent site ${o.name} switched back on for a retry`);
    }
    const keep = off.filter((x) => !back.has(x.id));
    // Switch off public sites failing continuously for a week.
    for (const i of list) {
      if (!i.enable || i.privacy === 'private' || siteDefinition(i.definitionName ?? '')) continue;
      const st = status.find((x) => x.indexerId === i.id);
      if (!st?.initialFailure || now - Date.parse(st.initialFailure) < WEEK) continue;
      if (!st.disabledTill || Date.parse(st.disabledTill) < now) continue; // recovered meanwhile
      const full = await p.get<Record<string, unknown>>(`/indexer/${i.id}`).catch(() => null);
      if (!full) continue;
      if (!(await p.put(`/indexer/${i.id}?forceSave=true`, { ...full, enable: false }, 60_000).then(() => true, () => false))) continue;
      keep.push({ id: i.id, name: i.name, at: now });
      // Saved at once: a restart later in this run must not leave it switched off and on no list.
      save(keep);
      log(`Torrent site ${i.name} has failed for a week — switched off, retried in a week`);
    }
    save(keep);
  };
  const id = setInterval(() => void run().catch(() => {}), intervalMs);
  const first = setTimeout(() => void run().catch(() => {}), 10 * 60_000);
  return () => {
    clearInterval(id);
    clearTimeout(first);
  };
}
