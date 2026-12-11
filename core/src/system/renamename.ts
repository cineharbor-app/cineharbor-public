/**
 * The rules for a library disk's new name (the rename from the app, `diskrename.ts`). The screen checks the same rules
 * for its button; Core decides. Each refusal is a code the screen says in plain words (web/src/i18n, libraryDisks.rename).
 *
 * Why each rule:
 * - NFC, and no letter that changes between NFC and NFD (accents, Hebrew points): HFS+ and APFS, Plex and docker compare
 *   paths in different forms, and a folder that is "the same" in one is another in the next.
 * - No `/` or `:` (a path separator on the Mac, in two forms), no quote, no control character.
 * - Not ending in a space and a number: that is the Mac's own mark of a disk mounted under another name, and the
 *   rename-back (`renamedLibraryDisk`) would read it so.
 * - Not a name any disk the Mac lists bears (mounted or not), nor one a library disk or the library move knows: a disk in
 *   a drawer comes back one day and would be mounted as "<name> 1".
 */

export type NameRefusal = 'name_empty' | 'name_chars' | 'name_marks' | 'name_long' | 'name_numbered' | 'name_same' | 'name_taken' | 'name_unknown';

export const NAME_MAX = 40;

/** Letters of any script, digits, space and `- _ . ( )`. */
const ALLOWED = /^[\p{L}\p{N} ._()-]+$/u;

/** The name as Core keeps and sends it: NFC. */
export const nfc = (s: string): string => s.normalize('NFC');

/** Two names the Mac would take for one (case does not count on its disks as Core uses them for names). */
export const sameName = (a: string, b: string): boolean => nfc(a).toLowerCase() === nfc(b).toLowerCase();

/**
 * Why `raw` cannot be the new name, or null. `present`: the disk's name now; `taken`: every name a disk the Mac lists
 * bears (null: the list could not be read, so nothing is called free — rule 6); `known`: names the app remembers (the
 * library disks, the library move's disks and their "old" names).
 */
export function nameRefusal(raw: string, o: { present: string; taken: string[] | null; known?: string[] }): NameRefusal | null {
  const form = rulesRefusal(raw);
  if (form) return form;
  const name = nfc(raw);
  if (sameName(name, o.present)) return 'name_same';
  if (!o.taken) return 'name_unknown';
  if ([...o.taken, ...(o.known ?? [])].some((t) => sameName(t, name))) return 'name_taken';
  return null;
}

/** The rules about the name's own letters (what the screen can check alone). */
export function rulesRefusal(raw: string): NameRefusal | null {
  if (typeof raw !== 'string' || !raw.length) return 'name_empty';
  const name = nfc(raw);
  // A letter that has another form in NFD (an accent, a Hebrew point) is stored differently by the Mac's disks.
  if (name.normalize('NFD') !== name || /\p{M}/u.test(name)) return 'name_marks';
  if (!ALLOWED.test(name)) return 'name_chars';
  if (name.trim() !== name || name.startsWith('.')) return 'name_chars';
  if ([...name].length > NAME_MAX) return 'name_long';
  if (/ \d+$/.test(name)) return 'name_numbered';
  return null;
}
