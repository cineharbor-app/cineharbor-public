/**
 * The Mac's side of the move to a new Mac (system/movemac.ts, movechecks.ts): what the two machines ask of the
 * engines, Plex, the disks and the network, in one place. The machines themselves are tested with fakes of this.
 */
import net from 'node:net';
import type { Db } from '../db.ts';
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { PlexClient } from '../plex/plex.ts';
import { configDir } from '../stack/layout.ts';
import { docker } from '../stack/docker.ts';
import { fromSite, names, sites } from '../sites/index.ts';
import { pauseDownloads, resumeDownloads } from '../engines/pause.ts';
import { runBackup } from './backup.ts';
import { diskInfo, listDisks, sameVolumeId, volumeMounted } from './disks.ts';
import { plexRunning, quitPlex, startPlex } from './plexapp.ts';
import { syncPlexNight, syncPlexQuiet } from '../plex/quiet.ts';
import { tvRecords, displayName } from '../tv/records.ts';
import { lanAddress, macEthernetAddress } from '../tv/network.ts';
import { firewall } from './firewall.ts';
import { AFTER_KEY, countResumeFiles, readHardwareUuid, type Counts, type PrepareDeps } from './movemac.ts';
import type { CheckDeps } from './movechecks.ts';

type World = { db: Db; stack: StackManager; settings: SettingsStore; secrets: SecretsStore; state: StateStore; channel: () => string; version: string; log: (m: string) => void };

const mountOf = (root: string) => /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? null;
const plexOf = (w: World) => {
  const s = w.secrets.get();
  return s.plexToken ? new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
};
const ready = async (w: World) => (await w.stack.status().catch(() => null))?.phase === 'ready';

/** A short connect to a TV's address: it answers or it does not (off, asleep, elsewhere). */
export function answers(ip: string, port: number, ms = 3_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port });
    const done = (ok: boolean) => (s.destroy(), resolve(ok));
    s.setTimeout(ms, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Plex's identity and the count of each library (Plex's own total, no item read). */
async function plexCounts(p: PlexClient) {
  const id = await p.machineId();
  const sections = await p.sections();
  const counted = [];
  for (const s of sections) counted.push({ title: s.title, type: s.type, count: await p.sectionCount(s.key) });
  return { id, name: (await p.identity()).name, sections: counted };
}

async function counts(w: World): Promise<Counts> {
  const e = w.stack.engines();
  const list = (await e.qbit.torrents()) as unknown as { hash: string; name: string; category?: string; tracker?: string }[];
  if (!Array.isArray(list)) throw new Error('torrents_not_read: the download program gave no list');
  const byCategory: Record<string, number> = {};
  const listed: { hash: string; name: string }[] = [];
  for (const t of list) {
    byCategory[t.category || '(none)'] = (byCategory[t.category || '(none)'] ?? 0) + 1;
    // By its own trackers (rule 5); one that cannot be told now stops the count (it is tried again).
    const is = await fromSite(e.qbit, t);
    if (is === null) throw new Error('torrents_not_read: a torrent\'s trackers could not be read');
    if (is) listed.push({ hash: t.hash.toLowerCase(), name: t.name });
  }
  const arr = async (c: typeof e.sonarr, p: string) => (await c.get<unknown[]>(p).catch(() => null))?.length ?? null;
  const plex = plexOf(w);
  const st = w.settings.get();
  const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)].filter((r): r is string => !!r);
  const disks = [];
  for (const root of roots) {
    const mount = mountOf(root);
    disks.push({ root, name: mount?.slice('/Volumes/'.length) ?? root, uuid: mount && volumeMounted(root) ? (await diskInfo(mount)).uuid : null });
  }
  const tvs = [
    ...tvRecords(w.state).map((t) => ({ name: displayName(t), kind: 'lg', ip: t.ip, port: 3000 })),
    ...(w.state.get<{ id: string }[]>('appletvs') ?? []).map((t) => ({ name: t.id, kind: 'apple_tv' })),
    ...(w.state.get<{ id: string }[]>('googletvs') ?? []).map((t) => ({ name: t.id, kind: 'google_tv' })),
  ];
  const sec = w.secrets.get();
  return {
    lan: (await macEthernetAddress()) ?? lanAddress(),
    // The private sites' torrents, under the installed site's stored name (the new Mac's Core reads it: names()).
    torrents: { total: list.length, byCategory, [names().manifestList]: listed } as unknown as Counts['torrents'],
    sonarr: await arr(e.sonarr, '/series'),
    radarr: await arr(e.radarr, '/movie'),
    plex: plex ? await plexCounts(plex).catch(() => null) : null,
    tvs,
    disks,
    settings: { channel: w.channel(), remote: !!sec.tunnelToken, telegram: !!sec.telegramToken && !!sec.telegramChatId, libraryRoot: st.libraryRoot },
  };
}

export function prepareWorld(w: World, o: { busy: () => string | null; waits: PrepareDeps['waits']; nobody: () => boolean; onTrial: () => boolean; restart: () => void }): PrepareDeps {
  return {
    state: w.state,
    stack: w.stack,
    ready: () => ready(w),
    setupComplete: () => !!w.settings.get().setupComplete,
    busy: o.busy,
    waits: o.waits,
    nobody: o.nobody,
    pause: () => pauseDownloads(w.stack, w.state),
    resume: () => resumeDownloads(w.stack, w.state),
    backup: async () => {
      const r = await runBackup(w.db, w.stack, w.state, w.log);
      return { complete: r.complete ?? !r.errors.length, errors: r.errors, dir: r.dir };
    },
    counts: () => counts(w),
    resumeFiles: () => countResumeFiles(configDir('qbittorrent')),
    uuid: readHardwareUuid,
    // The private sites' helper programs (their `move`): none installed, nothing to stop or start.
    stopHelpers: async () => Promise.all(sites().map((s) => s.move?.stop())),
    startHelpers: () => {
      for (const s of sites()) s.move?.start({ settings: w.settings, secrets: w.secrets, log: w.log });
    },
    plexBack: async () => {
      // Only what a library copy left (it is refused while one runs): nothing to do when no record is kept.
      if (!w.state.get('plex.quiet') && !w.state.get('plex.quietNight')) return;
      const p = plexOf(w);
      if (!p) throw new Error('plex_settings: no Plex account is linked to give the settings back');
      await syncPlexQuiet(p, w.state, false, w.log);
      await syncPlexNight(p, w.state, false, w.log);
    },
    plexRunning,
    onTrial: o.onTrial,
    quitPlex,
    startPlex,
    restart: o.restart,
    version: w.version,
    log: w.log,
  };
}

export function checksWorld(w: World, o: { updatesAnswered: () => string | null }): CheckDeps {
  return {
    state: w.state,
    engines: () => w.stack.status().catch(() => null),
    mounted: volumeMounted,
    idAt: async (mount) => (await diskInfo(mount)).uuid,
    findVolume: async (id) => {
      for (const d of (await listDisks().catch(() => [])).filter((x) => x.external)) if (sameVolumeId((await diskInfo(d.mountPoint)).uuid, id)) return d.mountPoint;
      return null;
    },
    torrents: async () => {
      const list = await w.stack.engines().qbit.torrents().catch(() => null);
      return Array.isArray(list) ? (list as unknown as { hash: string; name: string; state?: string }[]) : null;
    },
    titles: async () => {
      const e = w.stack.engines();
      const n = async (c: typeof e.sonarr, p: string) => (await c.get<unknown[]>(p).catch(() => null))?.length ?? null;
      return { sonarr: await n(e.sonarr, '/series'), radarr: await n(e.radarr, '/movie') };
    },
    plex: async () => {
      const p = plexOf(w);
      return p ? plexCounts(p).catch(() => null) : null;
    },
    plexConnected: () => !!w.secrets.get().plexToken,
    plexRunning,
    startPlex,
    answers: (ip, port) => answers(ip, port),
    tunnel: async () => {
      if (!w.secrets.get().tunnelToken) return 'off';
      const out = await docker(['inspect', '-f', '{{.State.Running}}', 'cineharbor-cloudflared']).catch(() => null);
      return out === null ? null : out.trim() === 'true' ? 'running' : 'stopped';
    },
    updates: async () => {
      const at = w.state.get<{ arrivedAt?: number }>(AFTER_KEY)?.arrivedAt ?? 0;
      const last = o.updatesAnswered();
      return { channel: w.channel(), answered: !!last && Date.parse(last) >= at };
    },
    lan: async () => (await macEthernetAddress()) ?? lanAddress(),
    firewall: () => firewall.read(),
    resume: () => resumeDownloads(w.stack, w.state),
    log: w.log,
  };
}
