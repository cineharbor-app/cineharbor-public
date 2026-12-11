import type { FastifyInstance } from 'fastify';
import type { StateStore } from '../discovery/candidates.ts';
import { PlayingWait, type LibraryDisks, type Kind } from '../system/librarydisks.ts';
import { EraseRefusal, type DiskErase } from '../system/diskerase.ts';
import { libraryLocked } from './api.ts';
import { KeptAnswers, marked } from '../engines/kept.ts';
import { noAnswer, QUICK_MS } from '../engines/quick.ts';
import { ViewingHeld, type NewAfter } from '../system/viewingjobs.ts';
import { heldAnswer } from './viewing.ts';
import type { GoneFolders } from '../plex/gonefolders.ts';
import { renameBusy, type DiskRename } from '../system/diskrename.ts';

/** Library disks: list, add/remove, where new items go, moving items between disks, disconnecting one. */
export async function diskRoutes(app: FastifyInstance, { disks, state, holdForViewing, erase, kept = KeptAnswers.none(), gone, rename }: { disks: LibraryDisks; state: StateStore; holdForViewing?: (e: NewAfter) => { id: string }; erase?: DiskErase; kept?: KeptAnswers; gone?: GoneFolders; rename?: DiskRename }) {
  // Adding or removing a disk changes the library's list of disks and restarts the engines: refused in the
  // same cases as a change of the library's place in Settings (a library move, Stop everything, a disk
  // disconnected on purpose). Until now only the screen's own list kept the copy's target disk out.
  const unlocked = () => {
    const why = libraryLocked(state);
    if (why) throw new Error(why);
  };
  /**
   * While a library disk's name changes (system/diskrename.ts), nothing else changes which disks there are or moves
   * titles between them: connect, the twin's rename, a move, a move-all, a disconnect, "Connected, start everything".
   */
  const notRenaming = () => {
    if (renameBusy(state)) throw new Error('rename_running');
  };
  const wrap = async <T>(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, fn: () => Promise<T> | T) => {
    try {
      return await fn();
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  };
  // (`itemsNotKnown`: the engines did not say just now what is on each disk; the header is how every page's answer says it.)
  app.get('/api/library-disks', async (_req, reply) => {
    const list = await disks.list();
    if ((list as { itemsNotKnown?: boolean }).itemsNotKnown) reply.header('x-cineharbor-not-known', 'items');
    if (!rename) return list;
    // The rename's record (no paths beyond the two names), and per row whether "Change name" can be tapped now (what
    // the card already knows; Core decides at the tap), with each row's volume id for the tap to name.
    // While closed (RENAME_OPEN false): no button, and the Mac is not asked for the rows' ids.
    const open = rename.opened();
    const busyWhy = !open ? 'not_open_yet' : libraryLocked(state) ?? (disks.movesRunning() ? 'move_running' : null);
    const ids: Record<string, string> = open ? await rename.rowIds((list as { disks: { slug: string; root: string; mounted: boolean }[] }).disks) : {};
    // A row whose id was only not read just now (a sleeping disk whose read timed out) says nothing and stays tappable:
    // the owner read "I could not tell which disk this is" as an error he never asked about. Core reads the id at the
    // tap, and a refused tap says why then.
    const unread = open ? rename.rowIdsUnread() : new Set<string>();
    return {
      ...list,
      rename: rename.view(),
      renameRows: (list as { disks: { slug: string; mounted: boolean; fsType: string | null }[] }).disks.map((d) => {
        const known = !!ids[d.slug] || unread.has(d.slug);
        return {
          slug: d.slug,
          uuid: ids[d.slug] ?? null,
          canRename: !busyWhy && d.mounted && (d.fsType === 'apfs' || d.fsType === 'hfs') && known,
          why: busyWhy ?? (!d.mounted ? 'disk_away' : d.fsType !== 'apfs' && d.fsType !== 'hfs' ? 'format_not_supported' : !known ? 'disk_unknown' : null),
        };
      }),
    };
  });
  if (rename) {
    // "Change name": answers at once with the record, or a refusal (409) with its code.
    app.post<{ Body: { slug?: string; to?: string; uuid?: string } }>('/api/library-disks/name', async (req, reply) => {
      const r = await rename.request(String(req.body?.slug ?? ''), String(req.body?.to ?? ''), String(req.body?.uuid ?? ''));
      return r.ok ? { ok: true, rename: rename.view() } : reply.code(409).send({ error: r.error });
    });
    app.post<{ Body: { id?: string; keep?: boolean } }>('/api/library-disks/name/answer', async (req, reply) => {
      const r = rename.answer(String(req.body?.id ?? ''), req.body?.keep !== false);
      return r.ok ? { ok: true, rename: rename.view() } : reply.code(409).send({ error: r.error });
    });
    app.post<{ Body: { id?: string } }>('/api/library-disks/name/retry', async (req, reply) => {
      const r = await rename.retry(String(req.body?.id ?? ''));
      return r.ok ? { ok: true, rename: rename.view() } : reply.code(409).send({ error: r.error });
    });
  }
  // A Plex library folder on a disk that is gone (plex/gonefolders.ts): offered on the card, removed only on the owner's
  // tap. The look is shared and kept two minutes (the card asks every 15 seconds). Plex not connected: nothing to say.
  if (gone) {
    app.get('/api/library-disks/plex-gone', async () => gone.recent());
    app.post<{ Body: { section?: string; folder?: string } }>('/api/library-disks/plex-gone/remove', async (req, reply) =>
      wrap(reply, async () => ({ ok: true, ...(await gone.remove(String(req.body?.section ?? ''), String(req.body?.folder ?? ''))), look: await gone.recent(0) })),
    );
  }
  // Disks that are plugged in and not mounted, and "Connect" one of them by its volume id.
  app.get('/api/library-disks/unmounted', async () => disks.unmountedForPage());
  app.post<{ Body: { uuid?: string } }>('/api/library-disks/connect', async (req, reply) => wrap(reply, async () => (notRenaming(), { ok: true, ...(await disks.connect(String(req.body?.uuid ?? ''))) })));
  // A disk that bears the library disk's name (a copy of a library, or an empty disk): renamed first, so the two are not mixed up.
  app.post<{ Body: { mount?: string; to?: string } }>('/api/library-disks/rename', async (req, reply) =>
    wrap(reply, async () => (notRenaming(), { ok: true, ...(await disks.renameTwin(String(req.body?.mount ?? ''), typeof req.body?.to === 'string' && req.body.to ? req.body.to : undefined)) })),
  );
  // `uuid`: sent by the button after an erase — only the very volume that was made is added (`not_that_disk`). An Add
  // that worked closes the erase's card.
  app.post<{ Body: { mount?: string; uuid?: string } }>('/api/library-disks/add', async (req, reply) =>
    wrap(reply, async () => {
      unlocked();
      const mount = String(req.body?.mount ?? '');
      const d = await disks.add(mount, typeof req.body?.uuid === 'string' && req.body.uuid ? req.body.uuid : undefined);
      erase?.added(mount);
      return d;
    }),
  );
  if (erase) {
    // A refusal of the erase: its code and what its sentence names (`{ error, data }`).
    const refused = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) =>
      reply.code(400).send(err instanceof EraseRefusal ? { error: err.code, ...(err.data ? { data: err.data } : {}) } : { error: err instanceof Error ? err.message : String(err) });
    // The question: answers at once with the look's id; the Mac is read in the background. `key`: the row's `erase.key`.
    app.post<{ Body: { key?: string } }>('/api/library-disks/erase/look', async (req) => erase.look(String(req.body?.key ?? '')));
    // The job and the pending notes; a look (and its token) only to whoever names it.
    app.get<{ Querystring: { look?: string } }>('/api/library-disks/erase', async (req) => erase.status(typeof req.query?.look === 'string' && req.query.look ? req.query.look : undefined));
    // The owner's answer. Nothing in it names a disk: the token does. Answers at once; the work runs behind the saved record.
    app.post<{ Body: { token?: string; typed?: string; name?: string; kind?: string; knowsCopy?: boolean } }>('/api/library-disks/erase', async (req, reply) => {
      try {
        const b = req.body ?? {};
        return erase.start({ token: b.token, typed: b.typed, name: b.name, kind: b.kind, knowsCopy: b.knowsCopy });
      } catch (err) {
        return refused(reply, err);
      }
    });
    // "Remove it from Plex" on the refusal for a Plex folder on a disk that is not a library disk (`key`: the row's
    // `erase.key`). It erases nothing; the sheet asks the question again afterwards. Answers once the disk is known, with
    // the saved phase (`plexRemove`); Plex is asked in the background, and the sheet follows it in the erase's status
    // (rule 8: it waited up to two minutes inside the request). `give`: the owner's yes, for a library's only folder, to
    // giving that library the library disk's folder first.
    app.post<{ Body: { key?: string; folder?: string; give?: boolean } }>('/api/library-disks/erase/plex-remove', async (req, reply) => {
      try {
        return { ok: true, plexRemove: await erase.plexRemove(String(req.body?.key ?? ''), String(req.body?.folder ?? ''), req.body?.give === true) };
      } catch (err) {
        return refused(reply, err);
      }
    });
    app.post<{ Body: { id?: string } }>('/api/library-disks/erase/close', async (req) => (erase.close(String(req.body?.id ?? '')), { ok: true }));
  }
  app.post<{ Body: { slug?: string; eject?: boolean } }>('/api/library-disks/remove', async (req, reply) =>
    wrap(reply, async () => (unlocked(), { ok: true, ...(await disks.remove(String(req.body?.slug ?? ''), !!req.body?.eject)) })),
  );
  app.post<{ Body: { slug?: string } }>('/api/library-disks/new-items', async (req, reply) => wrap(reply, () => (disks.setNewItemsDisk(String(req.body?.slug ?? 'main')), { ok: true })));
  // Tapped while someone watches: written down (the move's own checks passed, nothing was saved as a job),
  // and started by itself after the viewing.
  app.post<{ Body: { kind: Kind; ids: number[]; to: string } }>('/api/library-disks/move', async (req, reply) => {
    // The body is read inside the try: a request with no body, or ids that are not a list, is refused 400.
    let held: Extract<NewAfter, { job: 'move' }> | null = null;
    if (renameBusy(state)) return reply.code(409).send({ error: 'rename_running' });
    try {
      const kind = req.body.kind === 'tv' ? 'tv' : 'movie';
      const ids = (req.body.ids ?? []).map(Number);
      const to = String(req.body.to);
      held = { job: 'move', kind, ids, to };
      return await disks.move(kind, ids, to);
    } catch (err) {
      // A title that plays now: saved as a move that waits for that viewing (not the viewing mode's list).
      if (err instanceof PlayingWait) return { ok: true, waitsForTitle: { id: err.wait.id, tv: err.wait.tv, unknown: !!err.wait.unknown } };
      if (err instanceof ViewingHeld && held) return heldAnswer(reply, holdForViewing, held);
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  // The "x" on the line of a move that ended: saved, so it stays closed after a restart and on the other device. 409
  // `move_running`: that move has not ended (it has no line to close).
  app.post<{ Body: { id?: string } }>('/api/library-disks/move/close', async (req, reply) => (disks.closeMove(String(req.body?.id ?? '')) ? { ok: true } : reply.code(409).send({ error: 'move_running' })));
  // "Move all": Core's own queue, one title at a time (system/moveall.ts). Saved and answered at once (rule 8); a title
  // that plays waits inside the queue, and the copy pauses between files during a viewing, so nothing is held here.
  app.post<{ Body: { from?: string; to?: string; kind?: Kind } }>('/api/library-disks/move-all', async (req, reply) =>
    wrap(reply, async () => {
      notRenaming();
      const b = req.body ?? {};
      const kind = b.kind === 'tv' || b.kind === 'movie' ? b.kind : undefined;
      return { ok: true, moveAll: await disks.startMoveAll(String(b.from ?? ''), String(b.to ?? ''), kind) };
    }),
  );
  app.get('/api/library-disks/move-all', async () => ({ moveAll: disks.queue.status(), offer: disks.queue.backOffer() }));
  // "Pause the move" / "Resume" (saved: a restart keeps it paused).
  app.post<{ Body: { paused?: boolean } }>('/api/library-disks/move-all/pause', async (req, reply) =>
    wrap(reply, () => (disks.queue.setPaused(!!req.body?.paused), { ok: true, moveAll: disks.queue.status() })),
  );
  // "Cancel the move and bring everything back": saved and answered at once; a second tap gets the same run.
  app.post('/api/library-disks/move-all/cancel', async (_req, reply) => wrap(reply, async () => ({ ok: true, moveAll: await disks.queue.cancel() })));
  // "Try again" on a move-all (or a cancel) that ended with titles left as they were: the same run goes on with them.
  app.post('/api/library-disks/move-all/retry', async (_req, reply) => wrap(reply, () => (disks.queue.retryFailed(), { ok: true, moveAll: disks.queue.status() })));
  // "OK" on a move-all (or a cancel) that ended: the card stops showing it.
  app.post('/api/library-disks/move-all/close', async () => (disks.queue.close(), { ok: true }));
  // "Cancel" on a move that waits for its title's viewing. 409 `not_waiting`: it started, ended, or is starting now.
  app.post<{ Body: { id?: string } }>('/api/library-disks/move-wait/cancel', async (req, reply) =>
    disks.cancelWait(String(req.body?.id ?? '')) ? { ok: true } : reply.code(409).send({ error: 'not_waiting' }),
  );
  // A title's disk, on its page. A page's request: the engine gets the page's limit (on Nov 19 it waited the client's
  // thirty seconds and then answered 400), an engine that did not answer is the plain 503 every page knows, and the last
  // answer is given at once while the next is asked (engines/kept.ts).
  app.get<{ Querystring: { kind: Kind; id: string } }>('/api/library-disks/item', async (req, reply) => {
    const kind = req.query.kind === 'tv' ? 'tv' : 'movie';
    const id = Number(req.query.id);
    try {
      return marked(reply, await kept.serve('GET /api/library-disks/item', `${kind}:${id}`, () => disks.itemPlacement(kind, id, QUICK_MS)));
    } catch (err) {
      if (noAnswer(err)) return reply.code(503).send({ error: 'engines_unavailable' });
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.post<{ Body: { slug?: string } }>('/api/library-disks/disconnect', async (req, reply) => wrap(reply, async () => (notRenaming(), await disks.disconnect(String(req.body?.slug ?? '')), { ok: true })));
  /** macOS indexing on the external disks (see system/spotlight.ts). */
  app.get('/api/library-disks/indexing', async () => (await import('../system/spotlight.ts')).indexingStates());
  app.post('/api/library-disks/indexing/stop', async () => {
    const { log, ...r } = await (await import('../system/spotlight.ts')).stopIndexingWithPassword();
    // What macOS answered, whole, goes to the log (and so into the next report), never to the screen.
    for (const line of log ?? []) app.log.info(line);
    app.log.info(r.ok ? `macOS indexing turned off on: ${r.disks.join(', ') || '(already off)'}` : `Turning macOS indexing off failed: ${r.error}`);
    return r;
  });
  app.post('/api/library-disks/indexing/settings', async () => ((await (await import('../system/spotlight.ts')).openSpotlightSettings()), { ok: true }));
  app.post('/api/library-disks/reconnect', async (_req, reply) => wrap(reply, async () => (notRenaming(), await disks.reconnect(), { ok: true })));
}
