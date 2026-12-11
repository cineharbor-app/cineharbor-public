// What the screens of the library disk guards decide, as plain functions (tested in tools/shots/diskguards.test.mjs):
// the engines' card when another disk is at the library's path (Core's `diskChanged`, stack/manager.ts), the disks
// that hold a library already (`holdsLibrary`), and "Connect" for a disk that is plugged in and not mounted
// (`GET /api/library-disks/unmounted`, `POST /api/library-disks/connect`, system/librarydisks.ts).

/** A disk at a library disk's path that is not that disk (or that the Mac could not tell), as Core sends it. */
export interface DiskChanged {
  root: string;
  name: string;
  /** Its volume id, sent back by "This is the library disk now"; null when the Mac did not say. */
  uuid: string | null;
  /** Null: Core could not read them (never shown as "0 GB of 0 GB": a full disk would look empty). */
  sizeBytes: number | null;
  usedBytes: number | null;
  holdsLibrary: boolean;
}

/** A disk that is plugged in and not mounted (Core's `Unmounted`, system/disks.ts). */
export interface UnmountedDisk {
  device: string;
  name: string | null;
  uuid: string;
  sizeBytes: number;
  fsType: string;
}

export const size = (b?: number) => (b == null ? '?' : b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : `${(b / 1e9).toFixed(0)} GB`);

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const numOrNull = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const text = (x: unknown) => (typeof x === 'string' && x ? x : null);

/**
 * The engines' error as its code and the disk names after it ("library_disk_changed: Library Disk"), so a code of
 * Core's gets its own words. Core's codes have no space in them: anything else is an engine's own words, kept whole.
 */
export function engineError(error: string | null | undefined): { code: string; names: string } | null {
  if (!error) return null;
  const m = /^([a-z_]+): (.*)$/s.exec(error);
  return m ? { code: m[1], names: m[2] } : { code: error, names: '' };
}

/**
 * What is at the library's path, only while the start refuses it (else null, as for an older Core): another disk
 * (`library_disk_changed`), or the disk the start did not note as the library disk because no id is on file and a
 * copy of a library is mounted elsewhere (`library_disk_unknown` with Core's `diskUnnoted`): the owner says which.
 */
export function diskChangedOf(status: unknown): DiskChanged | null {
  const s = status as { phase?: unknown; error?: unknown; diskChanged?: unknown; diskUnnoted?: unknown } | null;
  const code = engineError(typeof s?.error === 'string' ? s.error : null)?.code;
  if (!s || s.phase !== 'error' || !(code === 'library_disk_changed' || (code === 'library_disk_unknown' && s.diskUnnoted === true))) return null;
  const d = s.diskChanged as Record<string, unknown> | null;
  if (!d || typeof d !== 'object') return null;
  const root = text(d.root);
  const name = text(d.name);
  if (!root || !name) return null;
  return { root, name, uuid: text(d.uuid), sizeBytes: numOrNull(d.sizeBytes), usedBytes: numOrNull(d.usedBytes), holdsLibrary: d.holdsLibrary === true };
}

/** The library disk itself connected under another name while the start refuses its place (Core's `diskElsewhere`). */
export interface DiskElsewhere {
  root: string;
  /** Where it is connected now ("Library 1"). */
  mount: string;
  /** The disk in its usual place; null: no disk, only a folder left there. */
  other: string | null;
  /** With no disk in its place: CineHarbor's own rename-back gives it its name back. */
  renamesBack: boolean;
}

const DISK_WAIT = ['library_disk_missing', 'library_disk_changed', 'library_disk_unknown'];

/** A disk that may be the library disk under another name, the Mac silent about its id (Core's `diskMaybeElsewhere`). */
export interface DiskMaybeElsewhere {
  root: string;
  /** Where it is connected ("Library 1"). */
  mount: string;
}

/** That disk, only while the start refuses the library disk's place (else null, as for an older Core). */
export function maybeElsewhereOf(status: unknown): DiskMaybeElsewhere | null {
  const s = status as { phase?: unknown; error?: unknown; diskMaybeElsewhere?: unknown } | null;
  if (!s || s.phase !== 'error' || !DISK_WAIT.includes(engineError(typeof s.error === 'string' ? s.error : null)?.code ?? '')) return null;
  const d = s.diskMaybeElsewhere as Record<string, unknown> | null;
  if (!d || typeof d !== 'object') return null;
  const root = text(d.root);
  const mount = text(d.mount);
  return root && mount ? { root, mount } : null;
}

/**
 * Whether the start's look at the other disks failed as a whole (Core's `diskLookFailed`), only while it refuses the
 * library disk's place: where the library disk is, is not known, so no disk switch is offered.
 */
export function lookFailedOf(status: unknown): boolean {
  const s = status as { phase?: unknown; error?: unknown; diskLookFailed?: unknown } | null;
  return !!s && s.phase === 'error' && DISK_WAIT.includes(engineError(typeof s.error === 'string' ? s.error : null)?.code ?? '') && s.diskLookFailed === true;
}

/** Whether a mount ("Library 1") carries the library disk's own name, with or without a number after it. */
const namedLike = (mount: string, name: string) => !!name && new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\d+)?$`, 'i').test(mount);

/** Where the library disk is connected under another name, only while the start refuses its place (else null). */
export function elsewhereOf(status: unknown): DiskElsewhere | null {
  const s = status as { phase?: unknown; error?: unknown; diskElsewhere?: unknown } | null;
  if (!s || s.phase !== 'error' || !DISK_WAIT.includes(engineError(typeof s.error === 'string' ? s.error : null)?.code ?? '')) return null;
  const d = s.diskElsewhere as Record<string, unknown> | null;
  if (!d || typeof d !== 'object') return null;
  const root = text(d.root);
  const mount = text(d.mount);
  if (!root || !mount) return null;
  return { root, mount, other: text(d.other), renamesBack: d.renamesBack === true };
}

/**
 * The engines card's error, as sentences one after the other: while the library disk is connected under another name,
 * where, and what brings it back — in place of the error's usual sentence. Another disk in its place: that one is
 * disconnected from the Library disks card (it ejects by the place, not by a name two disks may share), then the
 * rename-back gives the library disk its place (`otherDisk`), or, when the rename-back would not take it, the owner
 * plugs it in again (`otherDiskReplug`) or renames it, for a disk under a name of its own (`otherDiskRename`). Only a
 * folder left in its place: CineHarbor's rename-back, then the owner's eject and plug in (`leftover`); the same without
 * the rename-back (`leftoverReplug`); a rename in Finder only for a disk under a name of its own (`leftoverRename`).
 * The start that did not note the disk at the path (no id on file, a copy mounted elsewhere) has its own sentence.
 * Names set apart.
 */
export function enginesErrorWords(status: unknown): { key: string; vars: Record<string, string> }[] {
  const s = status as { error?: unknown; diskUnnoted?: unknown } | null;
  const error = typeof s?.error === 'string' ? s.error : null;
  const away = elsewhereOf(status);
  if (!away) {
    const w = engineErrorWords(error);
    const d = diskChangedOf(status);
    if (w && d && engineError(error)?.code === 'library_disk_unknown') {
      // The start noted no disk: the button is named only when the card shows it; else what he can do meanwhile. The
      // other disk (the one with the copy) is named as the Library disks card names it.
      const shown = adoptOffer(d, null, maybeElsewhereOf(status), lookFailedOf(status)) === 'adopt';
      const copy = text((s as { diskUnnotedCopy?: unknown }).diskUnnotedCopy);
      const name = engineError(error)?.names ?? '';
      const vars = { ...w.vars, other: isolate(copy ?? ''), name: isolate(name) };
      const notIt = !copy ? 'notIt' : namedLike(copy, name) ? 'notItReplug' : 'notItRename';
      return [
        { ...w, key: 'setup.engines.errors.library_disk_unnoted' },
        { key: `setup.engines.diskUnnoted.${shown ? 'adopt' : 'wait'}`, vars },
        { key: `setup.engines.diskUnnoted.${notIt}`, vars },
      ];
    }
    return w ? [w] : [];
  }
  const name = away.root.split('/')[2] ?? '';
  const vars = { mount: isolate(away.mount), other: isolate(away.other ?? ''), name: isolate(name) };
  const own = namedLike(away.mount, name);
  const then = away.other ? (away.renamesBack ? 'otherDisk' : own ? 'otherDiskReplug' : 'otherDiskRename') : away.renamesBack ? 'leftover' : own ? 'leftoverReplug' : 'leftoverRename';
  return [
    { key: 'setup.engines.diskElsewhere.connected', vars },
    { key: `setup.engines.diskElsewhere.${then}`, vars },
  ];
}

/**
 * What the card offers for the disk in the library's place: "This is the library disk now" (`adopt`), the sentence that
 * the Mac did not say which disk it is (`noId`), nothing while the library disk itself is connected under another
 * name (`none`: Core refuses that choice, `library_disk_elsewhere`), or, while another disk that may be the library disk
 * has no id from the Mac, the sentence that nothing is switched until that is known (`maybe`: Core refuses it too,
 * `library_disk_maybe_elsewhere`), or, while the look at the other disks failed as a whole, the sentence that nothing is
 * switched (`blind`: Core refuses it too, `library_disk_look_failed`).
 */
export function adoptOffer(d: DiskChanged, away: DiskElsewhere | null, maybe: DiskMaybeElsewhere | null = null, blind = false): 'adopt' | 'noId' | 'none' | 'maybe' | 'blind' {
  if (away) return 'none';
  if (blind) return 'blind';
  if (maybe) return 'maybe';
  return d.uuid ? 'adopt' : 'noId';
}

/**
 * The card of the disk in the library's place, from the engines' status as Core sends it (null: no such disk): the disk,
 * where the library disk is (or may be), whether the look at the other disks failed, whether the start noted no disk,
 * and what the card offers (`adoptOffer`). The panel shows exactly this.
 */
export function otherDiskCard(status: unknown): { d: DiskChanged; away: DiskElsewhere | null; maybe: DiskMaybeElsewhere | null; blind: boolean; unnoted: boolean; offer: ReturnType<typeof adoptOffer> } | null {
  const d = diskChangedOf(status);
  if (!d) return null;
  const away = elsewhereOf(status);
  const maybe = maybeElsewhereOf(status);
  const blind = lookFailedOf(status);
  return { d, away, maybe, blind, unnoted: (status as { diskUnnoted?: unknown }).diskUnnoted === true, offer: adoptOffer(d, away, maybe, blind) };
}

/** The engines' error as its sentence's key, with the disk names set apart (a Latin name inside a Hebrew sentence). */
export function engineErrorWords(error: string | null | undefined): { key: string; vars: { name: string; defaultValue: string } } | null {
  const e = engineError(error);
  return e ? { key: `setup.engines.errors.${e.code}`, vars: { name: isolate(e.names), defaultValue: error ?? '' } } : null;
}

/**
 * The question before "This is the library disk now": with how much is on the disk, or — when Core could not read
 * the sizes — without that sentence (the card leaves its amount line out too). `unnoted`: no disk was replaced; the
 * start did not note which of two disks with a library's folders is the library disk, and the question says that.
 */
export function adoptQuestion(d: DiskChanged, unnoted = false): { key: string; amounts: { used: string; total: string } | null } {
  // Isolated: "24.00 TB" inside a Hebrew sentence keeps its number before its unit.
  const amounts = d.sizeBytes == null || d.usedBytes == null ? null : { used: isolate(size(d.usedBytes)), total: isolate(size(d.sizeBytes)) };
  if (unnoted) return { key: 'setup.engines.diskChanged.confirmAdoptUnnoted', amounts };
  return amounts ? { key: 'setup.engines.diskChanged.confirmAdopt', amounts } : { key: 'setup.engines.diskChanged.confirmAdoptNoAmounts', amounts: null };
}

/** The disks to connect: only rows with an id to send back and a device; a list that is not one gives none. */
export function readUnmounted(body: unknown): UnmountedDisk[] {
  if (!Array.isArray(body)) return [];
  return body.flatMap((r) => {
    const x = r as Record<string, unknown> | null;
    if (!x || typeof x !== 'object') return [];
    const uuid = text(x.uuid);
    const device = text(x.device);
    if (!uuid || !device) return [];
    return [{ device, name: text(x.name), uuid, sizeBytes: num(x.sizeBytes), fsType: text(x.fsType) ?? '?' }];
  });
}

/** A disk to connect by its name; `what` is its size and format, which name it when it has no name. */
export const unmountedLabel = (d: UnmountedDisk) => ({ name: d.name, what: `${size(d.sizeBytes)} · ${d.fsType}` });

/** A disk that holds a library already gets its reason in place of Add (an older Core says nothing: Add). */
export const canAdd = (c: { holdsLibrary?: boolean }) => c.holdsLibrary !== true;

/** Core's reasons a disk cannot be added (`system/librarydisks.ts`), each with its words in place of Add. */
const NOT_ADDED = ['disk_is_library', 'disk_unknown', 'disk_unknown_long', 'disk_has_library', 'disk_has_library_same_name', 'disk_same_name'];

/**
 * What a disk that can be added shows: Add, or the reason in its place; the exFAT note only under Add. Core says the
 * reason (`reason`, the same answer its Add gives): the owner's own library disk under another name, a disk the Mac
 * did not name (neither is ever told to be erased or renamed; after ten minutes of the Mac's silence about it the
 * row says so and what to do, `disk_unknown_long`), a copy of a library, a disk named like one of the
 * library's disks (`sameNameAs` says which one: `name`). A Core that sends no reason: the copy first, then the name.
 */
export function candidateView(c: { fsType?: string | null; holdsLibrary?: boolean; sameNameAs?: string | null; reason?: string | null }): { add: boolean; reason: string | null; name?: string; exfatNote: boolean } {
  const same = text(c.sameNameAs);
  const why = c.reason !== undefined ? c.reason : !canAdd(c) ? 'disk_has_library' : same ? 'disk_same_name' : null;
  if (why == null) return { add: true, reason: null, exfatNote: c.fsType === 'exfat' };
  if (why === 'disk_same_name' && same) return { add: false, reason: 'disks.err.disk_same_name', name: same, exfatNote: false };
  // A disk the Mac opened for reading only: no Add, and the sentence says why and that an erase is the way (two
  // sentences, by its format: a Windows disk, or a disk that may be damaged).
  if (why === 'read_only') return { add: false, reason: c.fsType === 'ntfs' ? 'disks.erase.readOnlyWindows' : 'disks.erase.readOnlyOther', exfatNote: false };
  return { add: false, reason: NOT_ADDED.includes(why) && why !== 'disk_same_name' ? `disks.err.${why}` : 'disks.err.failed', exfatNote: false };
}

/**
 * A disk that can be added, as its row shows it: Add, or the reason's words in its place (with the name of the library
 * disk it is named like, set apart), and the exFAT note under Add only. The panel shows exactly this.
 */
export function candidateLine(c: Parameters<typeof candidateView>[0] & { renameTo?: string | null }): { add: boolean; words: { key: string; vars: { name: string } } | null; exfatNote: boolean; rename: string | null } {
  const v = candidateView(c);
  // A disk that bears a library disk's name (a copy of a library, or an empty disk): "Rename it" with the name Core
  // gives it. Core saying that no name is free (`renameTo: null`): no button, and the row says to leave both disks as
  // they are. A Core that sends no such field: the reason's own sentence, no button.
  const twin = v.reason === 'disks.err.disk_has_library_same_name' || v.reason === 'disks.err.disk_same_name';
  const rename = twin ? text(c.renameTo) : null;
  const key = twin && c.renameTo === null ? 'disks.err.disk_twin_no_name' : v.reason;
  return { add: v.add, words: key ? { key, vars: { name: isolate(v.name ?? '') } } : null, exfatNote: v.exfatNote, rename };
}

/** The buttons of a row of a disk that can be added, in their order: Add, or "Rename it" with the name, or none. */
export function rowActions(c: Parameters<typeof candidateLine>[0]): ({ kind: 'add' } | { kind: 'rename'; to: string })[] {
  const line = candidateLine(c);
  return line.add ? [{ kind: 'add' }] : line.rename ? [{ kind: 'rename', to: line.rename }] : [];
}

/**
 * A refusal of the Library disks card ("disk_same_name: Library Disk", "disk_other_name: Library Disk 1") as its words:
 * the code's own sentence, with the name set apart where it has one (`vars`), or the disk names in brackets after it
 * (`names`); a code with no words of its own (`known` says which have) gets the general words and keeps Core's raw
 * words to show under them (`detail`).
 */
export function refusalWords(e: string | undefined, known: (key: string) => boolean): { key: string; vars?: Record<string, string | number>; names?: string; detail?: string } {
  const [code, detail] = (e ?? 'failed').split(': ');
  // A disk that still holds downloads (Core: `n=…;k=…;until=<ISO>|ratio|none`): how many, how many owe the private site, until when.
  if (code === 'disk_has_downloads') return downloadsWords(detail);
  const key = `disks.err.${code.split(':')[0]}`;
  if (!known(key)) return { key: 'disks.err.otherPlain', detail: e };
  // A disk seen under another name: that name follows in brackets, as the disk names do on the Stop everything card.
  if (code === 'disk_other_name' && detail) return { key, names: detail.split(', ').map((m) => isolate(m.replace('/Volumes/', ''))).join(', ') };
  // A disk named like one of the library's disks: which one, set apart from the Hebrew around it.
  if (code === 'disk_same_name' && detail) return { key, vars: { name: isolate(detail) } };
  // The Mac refused a rename: its own words go under Details.
  if (code === 'rename_failed' && detail) return { key, detail: (e ?? '').slice('rename_failed: '.length) };
  return { key };
}

/** The words of `disk_has_downloads` from Core's numbers; the date in the reader's own clock. */
export function downloadsWords(detail: string | undefined, when: (ms: number) => string = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })): { key: string; vars: Record<string, string | number> } {
  const f = Object.fromEntries((detail ?? '').split(';').map((x) => x.split('=') as [string, string]));
  const n = Number(f.n) || 0;
  const k = Number(f.k) || 0;
  const at = Date.parse(f.until ?? '');
  if (!k) return { key: 'disks.err.disk_has_downloads_plain', vars: { n } };
  if (f.until === 'ratio' || !Number.isFinite(at)) return { key: 'disks.err.disk_has_downloads_ratio', vars: { n, k } };
  return { key: 'disks.err.disk_has_downloads', vars: { n, k, date: when(at) } };
}

/** The rows of disks to connect: each disabled while the panel is busy (a connect, or any other action of it). */
export function unmountedRows(list: UnmountedDisk[], busy: boolean): { disk: UnmountedDisk; name: string | null; what: string; disabled: boolean }[] {
  return list.map((disk) => ({ disk, ...unmountedLabel(disk), disabled: busy }));
}

const PLAIN = ['busy_connecting', 'stop_everything_on', 'library_move_running', 'disk_erase_running', 'not_answered', 'failed'];

/**
 * The words after a tap on Connect (`error` undefined: it worked). Those with the disk's name take `{{name}}`. A
 * library disk mounted by it says what comes next (`next`, Core's answer): "Connected, start everything", or the
 * engines by themselves — Core says so only when it is true. While another disk holds the library's path
 * (`enginesStopped`, Core's), the plain words and then a sentence (`more`) that the engines are still stopped.
 */
export function connectWords(error?: string, next?: unknown, enginesStopped?: unknown): { key: string; detail?: string; more?: string } {
  if (!error) {
    if (next === 'reconnect') return { key: 'disks.connectedReconnect' };
    if (next === 'engines') return { key: 'disks.connectedEngines' };
    return enginesStopped === true ? { key: 'disks.connected', more: 'disks.connectedEnginesStopped' } : { key: 'disks.connected' };
  }
  if (error === 'mount_failed') return { key: 'disks.connectFailed' };
  // The mount's minute ran out: the Mac goes on checking the disk and connects it by itself.
  if (error === 'mount_checking') return { key: 'disks.mountChecking' };
  // Not in the list now: unplugged meanwhile, or mounted already (another device, the Mac by itself).
  if (error === 'disk_not_found') return { key: 'disks.connectGone' };
  return PLAIN.includes(error) ? { key: `disks.err.${error}` } : { key: 'disks.err.otherPlain', detail: error };
}

/** The words of a refused "This is the library disk now" (the disk a sentence names, set apart, in `vars`). */
export function adoptWords(error: string): { key: string; detail?: string; vars?: { mount: string } } {
  if (['not_that_disk', 'disk_not_found', 'held', 'library_disk_elsewhere', 'library_disk_look_failed'].includes(error)) return { key: `setup.engines.diskChanged.err.${error}` };
  // Another disk that may be the library disk, its id not said by the Mac: which one, set apart.
  const maybe = /^library_disk_maybe_elsewhere: (.+)$/s.exec(error);
  if (maybe) return { key: 'setup.engines.diskChanged.err.library_disk_maybe_elsewhere', vars: { mount: isolate(maybe[1]) } };
  // Refused as the disks' routes are (a library move, Stop everything, a disk disconnected on purpose): their words.
  if (['library_move_running', 'stop_everything_on', 'disk_disconnected', 'disk_erase_running', 'erase_pending'].includes(error)) return { key: `disks.err.${error}` };
  if (error === 'not_answered' || error === 'failed') return { key: `disks.err.${error}` };
  return { key: 'disks.err.otherPlain', detail: error };
}

/** A refused Organize scan whose reason has its own words (null: the general words, with Core's code under Details). */
export function scanRefusalKey(code: string): string | null {
  if (['busy', 'changed', 'folder_not_found', 'library_folder', 'library_copy'].includes(code)) return `organize.failed.${code}`;
  if (['engines_held', 'disk_missing', 'library_not_set', 'engines_not_configured'].includes(code)) return `organize.error.${code}`;
  // No scan while a disk is being erased (it would read the disk under the Mac's tool): the card's own sentence.
  if (code === 'disk_erase_running') return 'disks.err.disk_erase_running';
  return null;
}

/**
 * Home's engines line when the start waits for a library disk (Core's `disk` on the item): it points to the Download
 * engines card instead of advising a restart, which cannot help. Null: the line's usual words.
 */
export function engineHealthKey(i: { id: string; level: string; params?: Record<string, string | number> }): string | null {
  if (i.id !== 'engines' || i.level !== 'error') return null;
  const disk = i.params?.disk;
  if (disk === 'library_disk_unnoted') return 'health.engines.diskUnnoted';
  return disk === 'library_disk_changed' ? 'health.engines.diskChanged' : disk === 'library_disk_unknown' || disk === 'library_disk_missing' ? 'health.engines.diskAway' : null;
}

/**
 * A library disk that is not connected, by its name (Core's `name`, the disks as the engines' start says them: "A, B"):
 * the sentence's key and the names, each isolated, for "…disk "{{name}}"…". Null: no name (a Core from before).
 */
export function diskMissingWords(name: unknown): { key: string; name: string } | null {
  if (typeof name !== 'string' || !name) return null;
  const names = name.split(', ');
  return { key: names.length > 1 ? 'health.engines.diskMissingMany' : 'health.engines.diskMissing', name: names.map(isolate).join('", "') };
}

/**
 * The same line from a page's failed answer: Core's 503 `engines_unavailable` says the cause when the engines are
 * stopped because a library disk is not connected (`disk`, `name`; api.ts's ApiError keeps them in `info`). Null:
 * any other failure, which keeps its own words.
 */
export function diskMissingOf(e: unknown): { key: string; name: string } | null {
  const x = e as { code?: unknown; info?: { disk?: unknown; name?: unknown } } | null;
  if (!x || typeof x !== 'object' || x.code !== 'engines_unavailable' || x.info?.disk !== 'library_disk_missing') return null;
  return diskMissingWords(x.info.name);
}

/**
 * What the question and the toast of "Disconnect safely" say comes next, for the row of the disk that only holds the
 * library disk's place (null: any other disconnect, its usual words). Known from the engines' status: the library disk
 * connected under another name with this row's disk in its place (`diskElsewhere`): the rename-back puts it back once
 * the place is free (`back`), else it is plugged in again (`replug`) or renamed in Finder, for a disk under a name of its
 * own (`rename`) — as the engines card says; another disk at this row's place and the library disk not known to be
 * anywhere (`library_disk_changed`): it is connected (`connect`), as the engines card's sentence says.
 */
export function placeTail(status: unknown, row: { root: string }): { key: string; vars: { mount: string; lib: string } } | null {
  const s = status as { phase?: unknown; error?: unknown; diskChanged?: unknown } | null;
  if (!s || s.phase !== 'error') return null;
  const away = elsewhereOf(status);
  const lib = row.root.split('/')[2] ?? '';
  if (away) {
    if (away.root !== row.root || !away.other) return null;
    const then = away.renamesBack ? 'back' : namedLike(away.mount, lib) ? 'replug' : 'rename';
    return { key: `disks.placeThen.${then}`, vars: { mount: isolate(away.mount), lib: isolate(lib) } };
  }
  const d = diskChangedOf(status);
  if (d && d.root === row.root && engineError(typeof s.error === 'string' ? s.error : null)?.code === 'library_disk_changed') return { key: 'disks.placeThen.connect', vars: { mount: '', lib: isolate(lib) } };
  return null;
}

/**
 * The question and the toast of "Disconnect safely", each as its parts in order. The row that only holds the library
 * disk's place (`placeTail`, from the engines' status read at the tap): what comes next, never "after you connect it
 * again". Every other row: the usual question, by how many downloads still have to keep sharing (`owing`; undefined:
 * it could not be told).
 */
export function disconnectWords(engines: unknown, owing: number | undefined, row: { name: string; root: string }): Record<'ask' | 'done', { key: string; vars: Record<string, string | number> }[]> {
  const place = placeTail(engines, row);
  if (place) return { ask: [{ key: 'disks.placeConfirm', vars: { name: row.name } }, place], done: [{ key: 'disks.placeUnplug', vars: { name: row.name } }, place] };
  const ask = owing === undefined ? 'disks.confirmDisconnectUnknown' : owing ? 'disks.confirmDisconnectOwing' : 'disks.confirmDisconnect';
  return { ask: [{ key: ask, vars: { name: row.name, n: owing ?? 0 } }], done: [{ key: 'disks.canUnplug', vars: { name: row.name } }] };
}

/**
 * A POST whose answer says only "ok" or why not. With no answer at all, or a 5xx with no code of Core's (the tunnel
 * answering for a Mac that is restarting or out of reach), it is not known whether it was done: `not_answered`.
 */
export async function postAnswer(url: string, body: unknown): Promise<{ ok: boolean; error?: string; body: Record<string, unknown> }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).catch(() => null);
  const got = (await res?.json().catch(() => null)) as unknown;
  const b = (got && typeof got === 'object' ? got : {}) as Record<string, unknown>;
  const code = typeof b.error === 'string' ? b.error : undefined;
  if (res?.ok) return { ok: true, body: b };
  return { ok: false, error: !res || (res.status >= 500 && !code) ? 'not_answered' : (code ?? 'failed'), body: b };
}

// Unicode "first strong isolate" and its end: a Latin disk name inside a Hebrew sentence keeps the quotes and the
// punctuation around it in place.
export const isolate = (s: string) => `${String.fromCharCode(0x2068)}${s}${String.fromCharCode(0x2069)}`;

/**
 * The indexing notice's sentences about the disks macOS still indexes (`GET /api/library-disks/indexing`). A disk
 * that has the app's marker is already asked to be left alone, which holds from its next mount: its sentence says
 * so, and what to do to get there. A disk without the marker (it could not be written) keeps the plain sentence.
 * The names are isolated: a Latin name inside Hebrew keeps the commas around it in place.
 */
export function indexingSentences(list: unknown): { key: 'disks.indexingOnMarked' | 'disks.indexingOn'; disks: string }[] {
  const on = (Array.isArray(list) ? list : []).filter((x): x is { name: string; marker?: unknown } => !!x && typeof x === 'object' && (x as { indexing?: unknown }).indexing === 'on' && typeof (x as { name?: unknown }).name === 'string');
  const names = (l: { name: string }[]) => l.map((x) => isolate(x.name)).join(', ');
  const marked = on.filter((x) => x.marker === true);
  const plain = on.filter((x) => x.marker !== true);
  return [...(marked.length ? [{ key: 'disks.indexingOnMarked' as const, disks: names(marked) }] : []), ...(plain.length ? [{ key: 'disks.indexingOn' as const, disks: names(plain) }] : [])];
}

/**
 * The words after a try to turn indexing off that did not work (`POST /api/library-disks/indexing/stop`), a line
 * for each thing to say. "macOS left it on" (Core: "still_on: <disks>") names the disks: one that has the app's
 * marker (`list`, the indexing answer read after the try) should stop by itself at its next connection, and is
 * told so; one without it was promised nothing and keeps the plain sentence. macOS's own words are in Core's log,
 * never on the screen (an older Core sent them after the names; they are dropped here). Anything else that is
 * not a code of ours keeps its words apart, under the sentence.
 */
export function indexingStopWords(error: string | undefined, list: unknown): { lines: { key: string; disks?: string }[]; detail?: string } {
  if (error === 'cancelled') return { lines: [{ key: 'disks.indexingCancelled' }] };
  if (error === 'no_answer') return { lines: [{ key: 'disks.indexingNoAnswer' }] };
  if (error === 'not_answered') return { lines: [{ key: 'disks.err.not_answered' }] };
  const still = /^still_on:\s*(.*?)(?:\s+—\s+macOS said:.*)?$/s.exec(error ?? '');
  if (still) {
    const names = still[1].split(', ');
    const hasMarker = (name: string) => (Array.isArray(list) ? list : []).some((x) => !!x && typeof x === 'object' && (x as { name?: unknown }).name === name && (x as { marker?: unknown }).marker === true);
    const say = (key: string, l: string[]) => (l.length ? [{ key, disks: l.map(isolate).join(', ') }] : []);
    return { lines: [...say('disks.indexingNotNow', names.filter(hasMarker)), ...say('disks.indexingStillOn', names.filter((n) => !hasMarker(n)))] };
  }
  return error && error !== 'failed' ? { lines: [{ key: 'disks.indexingFailed' }], detail: error } : { lines: [{ key: 'disks.err.failed' }] };
}

/**
 * The "Disk space" card's words (`GET /api/cleanup/space`): with the library on one disk, as they always were; with
 * other library disks connected, the figure is said to be the main disk's, and the others follow on a line of their
 * own. An older Core sends no `others`: one disk's words.
 */
export function spaceWords(space: unknown): { key: 'cleanup.free' | 'cleanup.freeMain'; others: { name: string; free: number }[] } {
  const list = (space as { others?: unknown } | null | undefined)?.others;
  const others = (Array.isArray(list) ? list : []).filter((x): x is { name: string; free: number } => !!x && typeof x.name === 'string' && typeof x.free === 'number');
  return { key: others.length ? 'cleanup.freeMain' : 'cleanup.free', others };
}

/** Home's disk line when the library sits on more than one disk (Core's `disks` on the item): it names the main disk. Null: the usual words. */
export function diskHealthKey(i: { id: string; level: string; params?: Record<string, string | number> }): string | null {
  return i.id === 'disk' && (i.level === 'ok' || i.level === 'warn') && Number(i.params?.disks) > 1 ? `health.disk.${i.level}Main` : null;
}

/**
 * The line under a library disk about its own downloads (Core's `downloads` and `parked` of the row, docs 6.25), or null:
 * Main, and a disk that takes none, say nothing (the card's help says where downloads land).
 */
export function downloadsHereKey(row: { main?: boolean; downloads?: unknown; parked?: unknown }): string | null {
  if (row.main) return null;
  if (row.downloads === 'on') return row.parked === 'link-proof' ? 'disks.downloadsHere.checking' : row.parked === 'films-only' ? 'disks.downloadsHere.test' : 'disks.downloadsHere.on';
  if (row.downloads === 'closed') return 'disks.downloadsHere.closed';
  if (row.downloads === 'draining') return 'disks.downloadsHere.draining';
  return null;
}

/** The holds of the engines that have their own words (`setup.engines.held.*`); any other says the plain "other". */
const HELD_WORDS = ['stop_everything', 'library_switch', 'disk_disconnected', 'disk_rename', 'host_switch'];
/** The words of one hold of the engines (Core's `holds`, some with `:<detail>`), never its raw code. */
export function heldKey(hold: string): string {
  const code = hold.split(':')[0];
  return `setup.engines.held.${HELD_WORDS.includes(code) ? code : 'other'}`;
}
