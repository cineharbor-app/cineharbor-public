/**
 * Typing into the text field the Apple TV has in focus (Plex's search, atv-search-1), as pyatv's Companion keyboard
 * does it (protocols/companion/api.py `text_input_command`, plist_payloads/rti_text_operations.py):
 *
 *  - `_tiStop` then `_tiStart` (requests): the answer's `_c._tiD`, when a field has the focus, is an NSKeyedArchiver
 *    archive (a binary plist) that names the field's session (`$top.sessionUUID`). With no field in focus the box
 *    answers without `_tiD` (pyatv: "Unfocused").
 *  - `_tiC` (an event, no answer): `{_tiV: 1, _tiD: <archive>}`, an `RTITextOperations` for that session: one that
 *    clears the field (`textToAssert` ""), then one that inserts the text (`keyboardOutput.insertionText`).
 *
 * The archives are built here as pyatv builds them (the same objects in the same order). Nothing of the text is ever
 * traced: only whether the field was there and the number of letters sent.
 */
import { plistRead, plistWrite, PlistUid, type Plist } from '../airplay/bplist.ts';

const U = (n: number) => new PlistUid(n);
const cls = (name: string) => ({ $classname: name, $classes: [name, 'NSObject'] });
const archive = (objects: Plist[]): Buffer => plistWrite({ $version: 100000, $archiver: 'RTIKeyedArchiver', $top: { textOperations: U(1) }, $objects: objects });

/** The operation that clears the field of this session. */
export function rtiClear(session: Buffer): Buffer {
  return archive(['$null', { $class: U(7), targetSessionUUID: U(5), keyboardOutput: U(2), textToAssert: U(4) }, { $class: U(3) }, cls('TIKeyboardOutput'), '', { 'NS.uuidbytes': session, $class: U(6) }, cls('NSUUID'), cls('RTITextOperations')]);
}
/** The operation that types `text` into the field of this session. */
export function rtiInsert(session: Buffer, text: string): Buffer {
  return archive(['$null', { keyboardOutput: U(2), $class: U(7), targetSessionUUID: U(5) }, { insertionText: U(3), $class: U(4) }, text, cls('TIKeyboardOutput'), { 'NS.uuidbytes': session, $class: U(6) }, cls('NSUUID'), cls('RTITextOperations')]);
}

/**
 * The field's session in a `_tiStart` answer's archive, as pyatv reads it (`$top.sessionUUID`, following references):
 * the 16 bytes, whether written plainly or as an NSUUID. Null when the archive is not one, or names no session.
 */
export function rtiSession(tiD: Buffer): Buffer | null {
  let p: Plist;
  try {
    p = plistRead(tiD);
  } catch {
    return null;
  }
  const top = p && typeof p === 'object' && !Array.isArray(p) && !Buffer.isBuffer(p) && !(p instanceof PlistUid) ? p : null;
  const objects = top && Array.isArray(top.$objects) ? top.$objects : null;
  const t = top?.$top;
  if (!objects || !t || typeof t !== 'object' || Array.isArray(t) || Buffer.isBuffer(t) || t instanceof PlistUid) return null;
  const follow = (v: Plist | undefined): Plist | undefined => (v instanceof PlistUid ? objects[v.n] : v);
  const s = follow(t.sessionUUID);
  if (Buffer.isBuffer(s)) return s.length === 16 ? s : null;
  if (s && typeof s === 'object' && !Array.isArray(s) && !(s instanceof PlistUid)) {
    const bytes = follow((s as Record<string, Plist>)['NS.uuidbytes']);
    return Buffer.isBuffer(bytes) && bytes.length === 16 ? bytes : null;
  }
  return null;
}

/**
 * Whose field it is (atv-search-1, L-1): the app its document's traits name (`appId`, `bundleId`, … anywhere in the
 * archive), and whether the field is a secure (password) one. Text is typed only into Plex's own field, never a
 * secure one. Only the answer: nothing of it is traced but which of the three it was.
 */
export function rtiField(tiD: Buffer): { apps: string[]; secure: boolean } {
  let p: Plist;
  try {
    p = plistRead(tiD);
  } catch {
    return { apps: [], secure: false };
  }
  const objects = p && typeof p === 'object' && !Array.isArray(p) && !Buffer.isBuffer(p) && !(p instanceof PlistUid) && Array.isArray(p.$objects) ? p.$objects : [];
  const follow = (v: Plist | undefined): Plist | undefined => (v instanceof PlistUid ? objects[v.n] : v);
  const apps: string[] = [];
  let secure = false;
  for (const o of objects) {
    if (!o || typeof o !== 'object' || Array.isArray(o) || Buffer.isBuffer(o) || o instanceof PlistUid) continue;
    for (const [k, v] of Object.entries(o)) {
      const val = follow(v);
      if (/^(appId|bundleId|bundleID|applicationIdentifier|appIdentifier)$/.test(k) && typeof val === 'string' && val !== '$null') apps.push(val);
      if (/^secureTextEntry$/i.test(k) && val === true) secure = true;
    }
  }
  return { apps, secure };
}

/** The archive's objects, following references from `$top`, for the readers below; null when it is no archive. */
function archiveOf(tiD: Buffer): { top: Record<string, Plist>; objects: Plist[] } | null {
  let p: Plist;
  try {
    p = plistRead(tiD);
  } catch {
    return null;
  }
  const isDict = (v: unknown): v is Record<string, Plist> => !!v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) && !(v instanceof PlistUid);
  if (!isDict(p) || !Array.isArray(p.$objects) || !isDict(p.$top)) return null;
  return { top: p.$top, objects: p.$objects };
}

/**
 * What the field's archive is made of, for the trace (atv-search-2: the owner's box named its app under none of the
 * keys read here): the key names of `$top` and of every dictionary among its objects, sorted, never a value. A key
 * name of another shape than a plain word (a dot, a space: it could be a value used as a key) is only counted.
 */
export function rtiKeyNames(tiD: Buffer): string {
  const a = archiveOf(tiD);
  if (!a) return 'not an archive';
  const plain = (k: string) => /^[A-Za-z$][A-Za-z0-9_$]{0,40}$/.test(k);
  const other = new Set<string>();
  const top = Object.keys(a.top).filter((k) => plain(k) || (other.add(k), false)).sort();
  const inner = new Set<string>();
  for (const o of a.objects) {
    if (!o || typeof o !== 'object' || Array.isArray(o) || Buffer.isBuffer(o) || o instanceof PlistUid) continue;
    for (const k of Object.keys(o)) (plain(k) ? inner : other).add(k);
  }
  return `$top: ${top.join(', ') || 'none'}; objects: ${[...inner].sort().join(', ') || 'none'}${other.size ? `; and ${other.size} other key name(s)` : ''}`;
}

/** The field's text so far, as pyatv reads it (`$top.documentState.docSt.contextBeforeInput`); null when not said. */
export function rtiText(tiD: Buffer): string | null {
  const a = archiveOf(tiD);
  if (!a) return null;
  const follow = (v: Plist | undefined): Plist | undefined => (v instanceof PlistUid ? a.objects[v.n] : v);
  let v: Plist | undefined = a.top.documentState;
  for (const k of ['docSt', 'contextBeforeInput']) {
    const d = follow(v);
    if (!d || typeof d !== 'object' || Array.isArray(d) || Buffer.isBuffer(d) || d instanceof PlistUid) return null;
    v = d[k];
  }
  const t = follow(v);
  return typeof t === 'string' ? t : null;
}
