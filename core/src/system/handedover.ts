/**
 * A Mac that handed over to a new one (system/movemac.ts): Core serves the web page and nothing else. No engine is
 * started, no timer runs, no Telegram is read (two Cores reading one bot take each other's messages), no TV or
 * Plex is touched. The page shows "This Mac handed over to the new one" with "Undo the move".
 *
 * Two things outside Core are stopped, once, because they would act from this Mac although nothing of Core runs:
 * a private site's helper programs, and the outside address's link (two Macs at one home address split the owner's requests), but
 * the link only from the second start on: the first start is the one the preparation itself asked for, and an undo
 * from away must stay possible until the owner runs Migration Assistant.
 */
import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Db } from '../db.ts';
import { StateStore } from '../discovery/candidates.ts';
import { SettingsStore } from '../settings.ts';
import { SecretsStore } from '../secrets.ts';
import { PUBLIC_DIR, VERSION } from '../config.ts';
import { MANIFEST_KEY, PREPARE_KEY, readHardwareUuid, undoHandover, type MoveManifest, type PrepareState } from './movemac.ts';
import { moveMacLines } from './movelines.ts';
import { formatStateNow } from './statenow.ts';
import { helperContainers } from '../sites/index.ts';
import { menuBarHandedOver } from './menubar.ts';
import { hostGuard, hostGuardLine } from './hostguard.ts';

/** What is stopped, how often it is tried, and how often the Mac's id is read again when it was not known. */
export const STOP_EVERY_MS = 5 * 60_000;
export const STOP_TRIES = 12;
export const ID_EVERY_MS = 60_000;

export interface HandedOverDeps {
  db: Db;
  /** docker, with its own limit (stack/docker.ts). */
  docker: (args: string[]) => Promise<string>;
  uuid?: () => Promise<string | null>;
  /** Ends Core (launchd starts it again). */
  restart: () => void;
  log: (m: string) => void;
}

/** The handed-over record as the page shows it. */
export function handedOverView(state: { get: <T>(k: string) => T | null }, idKnown: boolean) {
  const p = state.get<PrepareState>(PREPARE_KEY);
  const m = state.get<MoveManifest>(MANIFEST_KEY);
  return { at: p?.handedOver?.at ?? null, version: m?.version ?? VERSION, idKnown, backupDir: p?.backupDir ?? null };
}

export async function buildHandedOver(d: HandedOverDeps): Promise<{ app: FastifyInstance; stop: () => void }> {
  const state = new StateStore(d.db);
  const settings = new SettingsStore(d.db);
  const readId = d.uuid ?? readHardwareUuid;
  const p = state.get<PrepareState>(PREPARE_KEY);
  let idKnown = !!(await readId().catch(() => null));
  const timers: NodeJS.Timeout[] = [];

  // The first start after the preparation keeps the outside link; it is marked as used, so any later start stops it.
  const keepLink = !!p?.restartAsked;
  if (keepLink) state.set(PREPARE_KEY, { ...p, restartAsked: undefined });
  const toStop = [...helperContainers(), ...(keepLink ? [] : ['cineharbor-cloudflared'])];
  let tries = 0;
  const stopOutside = async () => {
    tries++;
    for (const name of [...toStop]) {
      const gone = await d.docker(['stop', '-t', '10', name]).then(
        () => true,
        (err) => /no such (object|container)/i.test(String(err instanceof Error ? err.message : err)),
      );
      if (gone) toStop.splice(toStop.indexOf(name), 1);
    }
    if (toStop.length && tries < STOP_TRIES) timers.push(setTimeout(() => void stopOutside().catch(() => {}), STOP_EVERY_MS));
    else if (toStop.length) d.log(`Handed over: ${toStop.join(', ')} could not be stopped (docker did not answer) — given up`);
  };
  void stopOutside().catch(() => {});

  // The Mac's id not known at the start: read again every minute; another Mac's id is the arrival (Core restarts).
  if (!idKnown) {
    const look = async () => {
      const id = await readId().catch(() => null);
      if (!id) return void timers.push(setTimeout(() => void look().catch(() => {}), ID_EVERY_MS));
      idKnown = true;
      if (p?.handedOver && id.toUpperCase() !== p.handedOver.uuid.toUpperCase()) {
        d.log('Handed over: this is another Mac — Core starts again to check the move');
        d.restart();
      }
    };
    timers.push(setTimeout(() => void look().catch(() => {}), ID_EVERY_MS));
  }

  const app = Fastify({ logger: true });
  // The same address check as the whole Core's (system/hostguard.ts): "Undo the move" is a change a foreign page must
  // not be able to send.
  const guardSecrets = new SecretsStore(d.db);
  const guard = hostGuard({ get: (k) => state.get(k), set: (k, v) => state.set(k, v), log: (m) => app.log.warn(m), tunnelSet: () => !!guardSecrets.get().tunnelToken });
  app.addHook('onRequest', guard.hook);
  const view = () => handedOverView(state, idKnown);
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/version', async () => ({ version: VERSION }));
  // The menu bar icon (system/menubar.ts) keeps asking: it says this Mac no longer runs CineHarbor.
  app.get('/api/menubar', async () => menuBarHandedOver(settings.get().language));
  app.get('/api/settings', async () => ({ ...settings.get(), handedOver: view() }));
  app.get('/api/move-mac', async () => ({ prepare: state.get(PREPARE_KEY) ?? { phase: 'idle' }, handedOver: view(), after: null }));
  app.post('/api/move-mac/undo', async (_req, reply) => {
    if (!undoHandover(state)) return reply.code(409).send({ error: 'not_handed_over' });
    d.log('Handed over: the owner undid the move — Core starts again and everything runs on this Mac');
    setTimeout(() => d.restart(), 1_000).unref();
    return { ok: true };
  });
  app.get('/api/state', async () => {
    const ps = await d.docker(['ps', '--format', '{{.Names}}']).catch(() => null);
    const running = ps === null ? null : ps.split('\n').filter((n) => /^cineharbor-/.test(n) && n !== 'cineharbor-cloudflared' && !helperContainers().includes(n)).length;
    const moved = moveMacLines({ get: (k) => state.get(k), now: Date.now(), holds: [], enginesUp: running === null ? null : running > 0, handedOverPage: true });
    const checked = hostGuardLine(guard.record(), Date.now());
    const lines = checked ? [...moved, checked] : moved;
    return { lines, broken: lines.reduce((n, l) => n + (l.broken?.length ?? 0), 0), text: formatStateNow(lines) };
  });
  if (fs.existsSync(PUBLIC_DIR)) {
    await app.register(fastifyStatic, { root: PUBLIC_DIR });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
      return reply.code(404).send({ error: 'handed_over' });
    });
  } else app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'handed_over' }));
  return {
    app,
    stop: () => {
      timers.forEach((t) => clearTimeout(t));
      guard.stop();
    },
  };
}
