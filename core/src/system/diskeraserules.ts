/**
 * The plain rules of the disk erase (see system/diskerase.ts): what may be offered, which disk a note is about, which
 * names and formats are allowed. Nothing here asks the Mac or changes anything, so the list of the card and the
 * machine itself judge by one rule, and a test can try every case.
 */
import { sameVolumeId, type ListedVolume } from './disks.ts';
import { oldDiskNames } from './migrate.ts';

/**
 * The gate of the copies: whether a disk that holds a copy of a library (`libraryCopy` in disks.ts: the library's
 * folders with files, any file in its CineHarbor folder, or the old disk of the library move) is offered for an erase.
 * Open since the erase's third pass was checked (the owner's decision, 15 November 2026): such a disk is erased with
 * its present name typed AND the tick, after the proof that every library disk is elsewhere, asked again right before
 * the act. While it was closed (0.9.248, the version of the first erase) such a disk got `erase_copy_later`. The
 * constant stays, and the card and the machine read it through a private member, so that a test can close the gate
 * and show that a closed gate offers nothing; nothing in the app closes it.
 */
export const ERASE_LIBRARY_COPIES = true;

export const ERASE = 'disks.erase';
export const ERASE_PENDING = 'disks.erasePending';
export const ERASE_LOG = 'disks.eraseLog';
export const ACTIVE = ['checking', 'erasing', 'looking'];

/** Whether a disk is being erased now (the mode "A disk being erased"): only the stored record says so. */
export const eraseActive = (state: { get: <T>(k: string) => T | null }): boolean => ACTIVE.includes(state.get<{ phase?: string }>(ERASE)?.phase ?? '');

/**
 * The longest an erase can be on its way (the check's 4 minutes, the tool's 10, the look's 30), and 15 minutes more.
 * A record still active after that was left so by something that broke (a write that failed, a run that died).
 */
export const ERASE_STALE = (4 + 10 + 30 + 15) * 60_000;

/**
 * Whether a disk being erased keeps an update's restart and the start of a Stop everything waiting. As `eraseActive`,
 * but a record left active for longer than the machine can ever take no longer holds them: else an update could not be
 * installed, and nothing stopped, until Core was restarted by hand. Every change of the disks themselves is still
 * refused by `eraseActive` (and that disk by its note), and State now keeps its `!!`. A record with no time on it holds.
 */
export function eraseHolds(state: { get: <T>(k: string) => T | null }, now = Date.now()): boolean {
  const rec = state.get<{ phase?: string; startedAt?: unknown }>(ERASE);
  if (!ACTIVE.includes(rec?.phase ?? '')) return false;
  return typeof rec!.startedAt !== 'number' || now - rec!.startedAt <= ERASE_STALE;
}

/** The usual form of a volume's id. Only such an id is ever handed to the Mac's tool: it cannot be read as anything else. */
export const eraseIdForm = (id: string | null | undefined): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? '');

/** The whole disk of a device ("disk4s2" → "disk4"). */
export const wholeOf = (device: string): string => /^disk\d+/.exec(device)?.[0] ?? device;

/** The real disks under a listed volume: for a volume of a container, the disk of EVERY store. */
export const physOf = (e: ListedVolume): string[] => (e.stores?.length ? [...new Set(e.stores.map(wholeOf))] : [wholeOf(e.device)]);

/** The partition's id that goes with a volume: its own, or for a volume of a container its one store's (null: not said). */
export function partIdOf(list: ListedVolume[], e: ListedVolume): string | null {
  if (!e.stores?.length) return e.partUuid;
  return e.stores.length === 1 ? (list.find((v) => v.device === e.stores![0])?.partUuid ?? null) : null;
}

const PLAIN_KINDS = new Set(['Apple_HFS', 'Apple_APFS', 'Microsoft Basic Data', 'Windows_NTFS', 'Windows_FAT_32', 'Windows_FAT_16', 'DOS_FAT_32', 'DOS_FAT_16', 'DOS_FAT_12']);
const HELPERS = new Set(['EFI', 'Preboot', 'Recovery', 'VM', 'Update']);

/**
 * The one shape an erase takes: one data partition on the real disk (the volume's own, or the one store of a container
 * that holds this volume alone) and beside it nothing but the Mac's small helper partition. A part of a set of disks,
 * or a kind of partition never seen, is refused as such: what is not known is never guessed.
 */
export function eraseShape(list: ListedVolume[], e: ListedVolume): 'erase_shape' | 'erase_part_of_set' | null {
  let own = e;
  if (e.stores?.length) {
    if (e.stores.length !== 1 || list.some((v) => v.device !== e.device && v.whole === e.whole)) return 'erase_shape';
    const store = list.find((v) => v.device === e.stores![0]);
    if (!store || store.stores?.length) return 'erase_shape';
    if (store.content !== 'Apple_APFS') return 'erase_part_of_set';
    own = store;
  } else {
    // A file system on a whole disk with no partition map has no partition of its own.
    if (!/^disk\d+s\d+$/.test(e.device)) return 'erase_shape';
    if (HELPERS.has(e.name ?? '') || e.content === 'EFI' || e.content === 'Apple_APFS') return 'erase_shape';
    if (!PLAIN_KINDS.has(e.content ?? '')) return /partition_scheme$/.test(e.content ?? '') ? 'erase_shape' : 'erase_part_of_set';
  }
  if (!/^disk\d+s\d+$/.test(own.device) || !/^disk\d+$/.test(own.whole)) return 'erase_shape';
  const beside = list.filter((v) => v.whole === own.whole && v.device !== own.device && v.content !== 'EFI');
  if (beside.some((v) => !PLAIN_KINDS.has(v.content ?? ''))) return 'erase_part_of_set';
  return beside.length ? 'erase_shape' : null;
}

/**
 * Two entries of the list with the target's id (its volume's, or its partition's when the Mac says one): they cannot
 * be told apart, and neither is erased. Every entry counts, mounted or not, whatever its kind.
 */
export function eraseTwin(list: ListedVolume[], uuid: string, partUuid: string | null, fsType: string | null): 'erase_twin_id' | 'erase_twin_factory' | null {
  const twice = list.filter((v) => sameVolumeId(v.uuid, uuid)).length > 1 || (!!partUuid && list.filter((v) => sameVolumeId(v.partUuid, partUuid)).length > 1);
  return !twice ? null : /^(msdos|exfat)$/i.test(fsType ?? '') ? 'erase_twin_factory' : 'erase_twin_id';
}

/** The root of a library disk whose id two entries of the list bear (null: none): then nothing is erased, of any disk. */
export const libraryTwin = (list: ListedVolume[], filed: { root: string; uuid: string }[]): string | null =>
  filed.find((f) => list.filter((v) => sameVolumeId(v.uuid, f.uuid)).length > 1)?.root ?? null;

/**
 * The library disk's name a volume is named like (null: none). The one comparison of a disk's name with the library's,
 * for the card's row and for Core's own look and check, so that a row never offers what the question refuses: the
 * case of letters does not count (the Mac's disks compare names so), spaces at the ends do not, and both names are
 * brought to one spelling of pointed letters (the Mac stores one, a keyboard may type the other).
 */
const plainName = (x: string) => x.trim().normalize('NFC').toLowerCase();
export function namedLike(name: string | null | undefined, libNames: string[]): string | null {
  const n = plainName(name ?? '');
  return n ? (libNames.find((l) => l && plainName(l) === n) ?? null) : null;
}

/** The note that an erase was begun and the Mac never said how it ended (see `DiskErase`, I7). */
export interface EraseNote {
  id: string;
  uuid: string;
  partUuid: string | null;
  whole: string;
  wholeSize: number;
  model: string | null;
  /** The volume's present name and size when the erase began (the name for the card only). */
  name: string | null;
  size: number;
  newName: string;
  boot: number | null;
  at: number;
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(a, b) * 0.02;

/**
 * Whether a listed volume is "that disk" of a note: by its volume id, by its partition's id when one was said, by its
 * real disk, or by the name the erase was to give it on a volume of that size. Wide on purpose: a disk that may be
 * half erased must not slip into the library under any of its faces.
 */
export function noteCovers(note: EraseNote, list: ListedVolume[], e: ListedVolume): boolean {
  if (sameVolumeId(e.uuid, note.uuid) || physOf(e).includes(note.whole)) return true;
  if (note.partUuid && sameVolumeId(partIdOf(list, e), note.partUuid)) return true;
  return !!e.name && e.name.toLowerCase() === note.newName.toLowerCase() && (!e.sizeBytes || !note.size || near(e.sizeBytes, note.size));
}

/**
 * What the card's row gets for the action: `{ key }` (offered: the volume's id, the one thing the page sends back),
 * `{ why }` (not offered, and why), or null (a row the action is never for: a disk that could be a library disk, one
 * the Mac did not name, one that bears a library disk's name and is renamed first).
 */
export function eraseOffer(
  list: ListedVolume[] | null,
  e: ListedVolume | undefined,
  row: { reason: string | null; fsType: string | null; holds: boolean; unread?: boolean },
  notes: EraseNote[],
  copies: boolean,
): { key: string } | { why: string } | null {
  if (row.reason !== null && row.reason !== 'disk_has_library' && row.reason !== 'read_only') return null;
  if (!list || !e?.uuid) return null;
  if (!eraseIdForm(e.uuid)) return { why: 'erase_id_form' };
  // Only a disk the Mac itself calls plugged in from outside; "did not say" is not "outside".
  if (e.external !== true) return { why: 'erase_not_external' };
  const twin = eraseTwin(list, e.uuid, partIdOf(list, e), row.fsType);
  if (twin) return { why: twin };
  const shape = eraseShape(list, e);
  if (shape) return { why: shape };
  if (notes.some((n) => noteCovers(n, list, e))) return { why: 'erase_pending' };
  // Whether it holds a copy of a library could not be found out: not offered, whatever the gate.
  if (row.unread) return { why: 'erase_unknown' };
  // Only with the gate closed, which the app as released never is (a test closes it).
  if (row.holds && !copies) return { why: 'erase_copy_later' };
  return { key: e.uuid };
}

/**
 * Why a new name is refused (null: it may be given). `taken`: every name in use now (null: could not be found out, and
 * then no name is free; undefined: not asked here). The name becomes a path inside the engines and in Plex, so only
 * plain English letters are taken. Case never counts: the Mac's disks compare names so.
 */
export function eraseNameWhy(name: string, o: { libNames: string[]; taken?: string[] | null; own?: string | null }): 'erase_name_bad' | 'erase_name_library' | 'erase_name_taken' | 'erase_names_unknown' | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,26}$/.test(name) || name.endsWith(' ') || name.includes('  ')) return 'erase_name_bad';
  const low = name.toLowerCase();
  for (const lib of o.libNames) {
    const l = lib.toLowerCase();
    // A library disk's name, the name the Mac gives its twin ("<name> 1"), and the names an old disk is given.
    const olds = oldDiskNames(lib).flatMap((n) => [n, ...[2, 3, 4, 5, 6, 7, 8, 9].map((i) => `${n} ${i}`)]).map((n) => n.toLowerCase());
    if (low === l || (low.startsWith(`${l} `) && /^\d+$/.test(low.slice(l.length + 1))) || olds.includes(low)) return 'erase_name_library';
  }
  if (o.taken === undefined) return null;
  if (o.taken === null) return 'erase_names_unknown';
  if (o.own && o.own.toLowerCase() === low) return null;
  return o.taken.some((t) => t.toLowerCase() === low) ? 'erase_name_taken' : null;
}

/** The first of "Library 2", "Library 3", … that may be given (null: none, or the names are not known). */
export const proposeName = (o: { libNames: string[]; taken: string[] | null }): string | null =>
  [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `Library ${n}`).find((n) => !eraseNameWhy(n, o)) ?? null;

export type EraseFormat = 'APFS' | 'Journaled HFS+';

/**
 * The format a disk gets, by its kind. Only the Mac's plain "yes, solid state" makes an SSD; anything else and the
 * owner is asked (`ask`). A disk that is APFS now and would have to become the hard disk's format is refused: that
 * needs a deeper erase than the one command this app gives.
 */
export function eraseFormat(solid: boolean | null, kind: string | null | undefined, map: string | null, fsNow: string | null): { format: EraseFormat; why: 'ssd' | 'hdd' | 'oldMap' } | { refused: 'erase_shape_apfs' } | { ask: true } {
  const ssd = solid === true ? true : kind === 'ssd' ? true : kind === 'hdd' ? false : null;
  if (ssd === null) return { ask: true };
  if (ssd && map === 'GUID_partition_scheme') return { format: 'APFS', why: 'ssd' };
  if (fsNow === 'apfs') return { refused: 'erase_shape_apfs' };
  return { format: 'Journaled HFS+', why: ssd ? 'oldMap' : 'hdd' };
}

/** Which is the likelier answer to "what kind of disk is this?", marked on the sheet. */
export const likelyKind = (fsNow: string | null, size: number): 'ssd' | 'hdd' => (fsNow === 'apfs' || size < 5e12 ? 'ssd' : 'hdd');

/**
 * The kind of the Mac's own words when it would not erase, for the advice. A guess until a real answer was seen: the
 * report prints the words, and words of no known kind get no advice but "see Details".
 */
export function saidKind(said: string | null | undefined): 'inUse' | 'notAllowed' | 'gone' | null {
  const t = said ?? '';
  if (/in use|busy|could ?n[o']t unmount|unable to unmount|failed to unmount/i.test(t)) return 'inUse';
  if (/not permitted|permission|not allowed|privilege|denied|not authori[sz]ed/i.test(t)) return 'notAllowed';
  if (/could ?n[o']t find|unable to find|not found|no such|does not exist/i.test(t)) return 'gone';
  return null;
}

/**
 * What the library move's card may say of its old disk: 'erased' when an erase of that very volume ended well,
 * 'maybe' when one was begun and its end is not known. Worked out from the erase's own record, log and note each time
 * it is asked: nothing is written into the move's record (one owner per saved value).
 */
export function oldDiskOf(state: { get: <T>(k: string) => T | null }, sourceUuid: string | null | undefined): 'erased' | 'maybe' | null {
  if (!sourceUuid) return null;
  type R = { phase?: string; target?: { uuid?: string } };
  const all = [state.get<R>(ERASE), ...(state.get<R[]>(ERASE_LOG) ?? [])].filter((r): r is R => !!r && sameVolumeId(r.target?.uuid, sourceUuid));
  if (all.some((r) => r.phase === 'done')) return 'erased';
  const notes = state.get<EraseNote[]>(ERASE_PENDING) ?? [];
  return all.some((r) => r.phase === 'unknown' || r.phase === 'erasing' || r.phase === 'looking') || notes.some((n) => sameVolumeId(n.uuid, sourceUuid)) ? 'maybe' : null;
}

/**
 * The volume id the stored library move names as its old disk, for "does this disk hold a copy of the library"
 * (`libraryCopy` in disks.ts) — null when there is none, and null once the erase's own record or log says that very
 * volume was erased (`oldDiskOf`: 'erased'): a Mac that keeps a volume's id over the erase would otherwise have the
 * empty, erased disk count as the move's old disk for ever. An erase whose end is not known changes nothing.
 */
export function moveSourceOf(state: { get: <T>(k: string) => T | null }): string | null {
  const source = state.get<{ sourceUuid?: string }>('migrate')?.sourceUuid;
  return source && oldDiskOf(state, source) !== 'erased' ? source : null;
}
