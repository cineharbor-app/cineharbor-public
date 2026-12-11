// What the page of "Erase and make ready for the library" decides, as plain functions (tested in
// tools/shots/diskerase.test.mjs): what a row of the Library disks card gets, when the red button is alive, what is
// sent, and the words of every state and refusal Core can send (core/src/system/diskerase.ts, diskeraserules.ts).
// The page never decides what may be erased: it shows what Core says and sends back the token Core gave, what the
// owner typed, the new name, the kind and the tick — nothing that names a disk.
import { isolate, size } from './diskguards.ts';
import { sites } from './sites/index.ts';

/** The app's `t`: a key and its values → the sentence ('' with `defaultValue: ''` when the key has no words). */
export type Say = (key: string, vars?: Record<string, unknown>) => string;

const text = (x: unknown) => (typeof x === 'string' && x ? x : null);
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const obj = (x: unknown) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : null);
const known = (t: Say, key: string) => !!t(key, { defaultValue: '' });
/** A disk's name, or null for none: a name of nothing but spaces is no name (typing nothing must never confirm an erase). */
const diskName = (x: unknown) => (typeof x === 'string' && x.trim() ? x : null);

/** A row's `erase` as Core sends it: offered with the volume's id, not offered and why, or nothing (also an older Core). */
export function eraseOf(c: { erase?: unknown }): { key: string } | { why: string } | null {
  const e = obj(c.erase);
  const key = text(e?.key);
  const why = text(e?.why);
  return key ? { key } : why ? { why } : null;
}

/**
 * What a row of a disk that is not in the library shows for the erase: the button (with the id to send back), or the
 * sentence why there is none — on a row that cannot be added as it is (a copy of a library, a disk opened for
 * reading only), for an erase whose end is not known, and on any row for "could not find out" and "a copy is not
 * erased yet"; any other row with Add and no erase says nothing more. `noAdd`: the
 * disk with an erase pending shows no Add either (Core refuses it, and the sentence says so).
 */
export function eraseRow(t: Say, c: { erase?: unknown; reason?: string | null }): { key: string | null; words: string | null; noAdd: boolean } {
  const e = eraseOf(c);
  if (!e) return { key: null, words: null, noAdd: false };
  if ('key' in e) return { key: e.key, words: null, noAdd: false };
  const pending = e.why === 'erase_pending';
  // Also on a row that can be added: Core could not find out what is on the disk, or (an older Core only: its gate
  // for a copy was closed) does not erase a copy of a library yet — without the sentence such a row would simply lack
  // its button, with no word why.
  const said = pending || c.reason === 'disk_has_library' || c.reason === 'read_only' || e.why === 'erase_unknown' || e.why === 'erase_copy_later';
  // "Could not find out" on a row has words of its own: the sheet's sentence answers a question, and none was asked here.
  const key = e.why === 'erase_unknown' ? 'disks.erase.rowUnread' : `disks.err.${e.why}`;
  return { key: null, words: said && known(t, key) ? t(key) : null, noAdd: pending };
}

/** The format as the owner knows it from Disk Utility. */
export const formatName = (f: unknown) => (f === 'Journaled HFS+' ? 'Mac OS Extended (Journaled)' : (text(f) ?? '?'));

/** The same inside a sentence: set apart from the Hebrew around it, and kept on one line (cut in two at the end of a
 *  line, its brackets land on the wrong sides). */
const formatSaid = (f: unknown) => isolate(formatName(f).replaceAll(' ', '\u00a0'));

/** A disk in a sentence: its name in quotes, set apart from the Hebrew around it, or "the disk with no name" and its size. */
export const diskText = (t: Say, d: { name: string | null; size: number | null }) => (d.name ? `"${isolate(d.name)}"` : t('disks.erase.noName', { size: isolate(size(d.size ?? undefined)) }));

/**
 * The refusal for a private site's downloads saved on the disk, as Core sends it when the installed site gives no spelling
 * of its own (Core's `NEUTRAL_NAMES`: `eraseCode`, `eraseCount`; a test keeps the two sides equal).
 */
export const SITE_REFUSAL = { code: 'erase_used_by_private', count: 'private' };

/** What the sentence of a refusal names, by its code (Core's `data`), each set apart from the Hebrew around it. */
function refusalVars(t: Say, code: string, data: Record<string, unknown> | null): Record<string, string | number> {
  const d = data ?? {};
  const iso = (k: string) => isolate(text(d[k]) ?? '');
  if (code === 'erase_not_calm') {
    const now = `disks.erase.now.${text(d.now) ?? 'other'}`;
    return { now: t(known(t, now) ? now : 'disks.erase.now.other') };
  }
  if (code === 'erase_format_missing') return { format: formatSaid(d.format) };
  if (code === 'erase_used_by_downloads') return { n: num(d.n) ?? 0, name: iso('name') };
  // A private site's downloads on the disk: an installed site's own code and count's key, or the neutral ones (as Core stores them).
  const own = [...sites.flatMap((s) => (s.eraseRefusal ? [s.eraseRefusal] : [])), SITE_REFUSAL].find((r) => r.code === code);
  if (own) return { n: num(d.n) ?? 0, [own.count]: num(d[own.count]) ?? 0, name: iso('name') };
  if (code === 'erase_used_by_rootfolder' || code === 'erase_used_by_plex') return { folder: iso('folder') };
  return { name: iso('name') };
}

/**
 * A refusal as its words: the code's own sentence with what it names, or — for a code this page has no words for —
 * the general words, with Core's code to show under them (`detail`), never a raw key in the sentence's place.
 */
export function refusalText(t: Say, code: string | null | undefined, data?: unknown): { text: string; detail?: string } {
  const c = code || 'failed';
  const key = `disks.err.${c}`;
  if (!/^[a-z_]+$/.test(c) || !known(t, key)) return { text: t('disks.err.otherPlain'), detail: c };
  return { text: t(key, refusalVars(t, c, obj(data))) };
}

/** What the owner is shown before he answers, as Core read it at this look (`show`); null: an answer that is not one. */
export interface EraseShow {
  name: string | null;
  mount: string;
  size: number;
  fsType: string | null;
  readOnly: boolean;
  /** 'ssd' only when the Mac itself said so; null: the owner is asked. */
  kind: 'ssd' | null;
  kindLikely: 'ssd' | 'hdd';
  formats: Record<'ssd' | 'hdd', { format: string; reason: string } | { why: string; data?: unknown } | null>;
  used: number;
  almostEmpty: boolean;
  holdsCopy: boolean;
  /** Why it counts as a copy (Core's `libraryCopy`): the library's folders with files, files elsewhere in its
   *  CineHarbor folder, or the old disk of a library move. An older Core names none: the library's folders. */
  copyBy: 'library' | 'folder' | 'move';
  libHolds: number | null;
  moreHere: boolean;
  moveEnded: string | null;
  sameAsOther: boolean;
  proposedName: string | null;
}

export function readShow(x: unknown): EraseShow | null {
  const s = obj(x);
  const mount = text(s?.mount);
  const total = num(s?.size);
  if (!s || !mount || total === null) return null;
  const fmt = (v: unknown) => {
    const f = obj(v);
    if (!f) return null;
    return text(f.format) ? { format: text(f.format)!, reason: text(f.reason) ?? '' } : { why: text(f.why) ?? 'erase_unknown', data: f.data };
  };
  const formats = obj(s.formats);
  return {
    name: diskName(s.name),
    mount,
    size: total,
    fsType: text(s.fsType),
    readOnly: s.readOnly === true,
    kind: s.kind === 'ssd' ? 'ssd' : null,
    kindLikely: s.kindLikely === 'hdd' ? 'hdd' : 'ssd',
    formats: { ssd: fmt(formats?.ssd), hdd: fmt(formats?.hdd) },
    used: num(s.used) ?? 0,
    almostEmpty: s.almostEmpty === true,
    holdsCopy: s.holdsCopy === true,
    copyBy: s.copyBy === 'folder' || s.copyBy === 'move' ? s.copyBy : 'library',
    libHolds: num(s.libHolds),
    moreHere: s.moreHere === true,
    moveEnded: text(s.moveEnded),
    sameAsOther: s.sameAsOther === true,
    proposedName: text(s.proposedName),
  };
}

/** A look as Core answers it to whoever names it (null: Core no longer has it — it restarted, or ten minutes passed). */
export function readLook(x: unknown): { state: 'reading' } | { state: 'ready'; token: string; show: EraseShow } | { state: 'refused'; code: string; data: unknown; repeated: boolean } | null {
  const l = obj(x);
  if (!l) return null;
  if (l.state === 'reading') return { state: 'reading' };
  if (l.state === 'refused') return { state: 'refused', code: text(l.code) ?? 'erase_unknown', data: l.data, repeated: l.repeated === true };
  const token = text(l.token);
  const show = readShow(l.show);
  // "Ready" with no token (it was used) or nothing to show is a question that can no longer be answered.
  return l.state === 'ready' && token && show ? { state: 'ready', token, show } : { state: 'refused', code: 'erase_question_old', data: null, repeated: false };
}

/** What the owner filled in on the sheet. */
export interface EraseForm {
  typed: string;
  name: string;
  kind: 'ssd' | 'hdd' | null;
  knows: boolean;
}

/** The page's copy of the plain rule for a new name's letters (Core checks again at the tap, and the names that are taken). */
export const nameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9 _-]{0,26}$/.test(name) && !name.endsWith(' ') && !name.includes('  ');

/**
 * Whether what was typed is the disk's present name exactly as shown: the case of letters counts, spaces at both ends
 * do not, and both sides are brought to one spelling of accented and pointed letters. A disk with no name (also a
 * name of nothing but spaces): the word "erase" (any case) or "מחק". Core checks the same against the name it read itself.
 */
export function typedRight(typed: string, name: string | null): boolean {
  const said = typed.trim().normalize('NFC');
  return !name?.trim() ? said.toLowerCase() === 'erase' || said === 'מחק' : said === name.trim().normalize('NFC');
}

/** Whether the owner is asked what kind of disk it is (the Mac did not say "solid state"), and the answers, the likelier first. */
export const kindAsked = (show: EraseShow) => show.kind !== 'ssd';
export const kindChoices = (show: EraseShow): ('ssd' | 'hdd')[] => (show.kindLikely === 'hdd' ? ['hdd', 'ssd'] : ['ssd', 'hdd']);

/** The kind the format goes by: the Mac's own, or the owner's answer (null: not answered yet). */
const kindOf = (show: EraseShow, form: Pick<EraseForm, 'kind'>) => (kindAsked(show) ? form.kind : 'ssd');

/**
 * The line about the format the disk will get, for the kind that is known now: its sentence, or why this disk is not
 * erased as that kind (then the red button is dead); null while the kind is not answered.
 */
export function formatLine(t: Say, show: EraseShow, form: Pick<EraseForm, 'kind'>): { ok: boolean; text: string; detail?: string } | null {
  const kind = kindOf(show, form);
  if (!kind) return null;
  const f = show.formats[kind];
  if (!f) return { ok: false, ...refusalText(t, 'erase_unknown') };
  if ('why' in f) return { ok: false, ...refusalText(t, f.why, f.data) };
  const key = f.reason === 'oldMap' ? 'formatOldMap' : f.format === 'APFS' ? 'formatSsd' : 'formatHdd';
  return { ok: true, text: t(`disks.erase.${key}`) };
}

/** The red button is alive only when the format, the new name, the typed name and (when asked) the tick are in order. */
export function confirmReady(t: Say, show: EraseShow, form: EraseForm): boolean {
  return formatLine(t, show, form)?.ok === true && nameOk(form.name) && typedRight(form.typed, show.name) && (!show.holdsCopy || form.knows);
}

/** What the answer carries: the token, the typed text, the new name, the kind when it was asked, the tick when it was asked. */
export function eraseBody(token: string, show: EraseShow, form: EraseForm): { token: string; typed: string; name: string; kind?: 'ssd' | 'hdd'; knowsCopy?: true } {
  return { token, typed: form.typed, name: form.name, ...(kindAsked(show) && form.kind ? { kind: form.kind } : {}), ...(show.holdsCopy && form.knows ? { knowsCopy: true } : {}) };
}

/** The sheet's first line: the question with the disk's name, or with its size for a disk that has none. */
export const sheetTitle = (t: Say, show: EraseShow) => (show.name ? t('disks.erase.title', { name: isolate(show.name) }) : t('disks.erase.titleNoName', { size: isolate(size(show.size)) }));

/** The red button's words. */
export const yesWords = (t: Say, show: EraseShow) => (show.name ? t('disks.erase.yes', { name: isolate(show.name) }) : t('disks.erase.yesNoName'));

/** The sentence of a disk the Mac opened for reading only, by its format. */
export const readOnlyKey = (fsType: string | null | undefined) => (fsType === 'ntfs' ? 'disks.erase.readOnlyWindows' : 'disks.erase.readOnlyOther');

/** What is said about the disk above the fields, line by line (the facts Core read at this look). */
export function showLines(t: Say, show: EraseShow, form: Pick<EraseForm, 'kind'>, date: (iso: string) => string): { what: string; facts: string[]; warn: string[] } {
  const kind = kindOf(show, form);
  const what = t('disks.erase.what', { size: isolate(size(show.size)), kind: t(kind === 'ssd' ? 'disks.erase.kindSsd' : kind === 'hdd' ? 'disks.erase.kindHdd' : 'disks.erase.kindDisk'), fs: isolate(show.fsType ?? '?') });
  const used = isolate(size(show.used));
  const facts: string[] = [];
  const warn: string[] = [];
  if (show.sameAsOther) warn.push(t('disks.erase.sameAsOther', { mount: isolate(show.mount), used }));
  if (show.readOnly) facts.push(t(readOnlyKey(show.fsType)));
  facts.push(show.almostEmpty ? t('disks.erase.almostEmpty') : t('disks.erase.used', { used, total: isolate(size(show.size)) }));
  if (show.holdsCopy) {
    warn.push(t(show.copyBy === 'folder' ? 'disks.erase.holdsCopyFolder' : show.copyBy === 'move' ? 'disks.erase.holdsCopyMove' : 'disks.erase.holdsCopy'));
    if (show.libHolds !== null) facts.push(t('disks.erase.libHolds', { lib: isolate(size(show.libHolds)) }));
    if (show.moreHere) warn.push(t('disks.erase.moreHere'));
  }
  if (show.moveEnded) facts.push(t('disks.erase.moveEnded', { date: isolate(date(show.moveEnded)) }));
  return { what, facts, warn };
}

/** The erase's record as the card gets it (`GET /api/library-disks/erase` → `job`); null: none, or an answer that is not one. */
export interface EraseJob {
  id: string;
  phase: string;
  disk: { name: string | null; size: number | null };
  newName: string;
  format: string | null;
  until: number | null;
  sentence: string | null;
  code: string | null;
  data: unknown;
  repeated: boolean;
  said: string | null;
  mount: string | null;
  missing: string[];
  startMeanwhile: boolean;
  add: { mount: string; uuid: string } | null;
  addWhy: string | null;
}

export function readJob(x: unknown): EraseJob | null {
  const j = obj(x);
  const id = text(j?.id);
  const phase = text(j?.phase);
  if (!j || !id || !phase) return null;
  const disk = obj(j.disk);
  const add = obj(j.add);
  return {
    id,
    phase,
    disk: { name: diskName(disk?.name), size: num(disk?.size) },
    newName: text(j.newName) ?? '',
    format: text(j.format),
    until: num(j.until),
    sentence: text(j.sentence),
    code: text(j.code),
    data: j.data,
    repeated: j.repeated === true,
    said: text(j.said),
    mount: text(obj(j.result)?.mount),
    missing: Array.isArray(j.missing) ? j.missing.filter((m): m is string => typeof m === 'string') : [],
    startMeanwhile: j.startMeanwhile === true,
    // The one button after success sends the mount AND the id Core gave: without both there is no button.
    add: text(add?.mount) && text(add?.uuid) ? { mount: text(add?.mount)!, uuid: text(add?.uuid)! } : null,
    addWhy: text(j.addWhy),
  };
}

export const ACTIVE = ['checking', 'erasing', 'looking'];

/** Whether a disk is being checked, erased or looked at right now. */
export const jobActive = (job: EraseJob | null) => !!job && ACTIVE.includes(job.phase);

/**
 * The card of the erase: its sentences in order, how it is coloured, the Mac's own words for "Details", and its
 * buttons. During: why it waits and until when. After: what happened and what to do next. `add` only when Core says
 * the erased disk may be added now, with the mount and the id to send.
 */
export function jobView(t: Say, job: EraseJob, clock: (ms: number) => string): { lines: string[]; tone: 'wait' | 'ok' | 'bad' | 'unknown'; details: string | null; add: { mount: string; uuid: string } | null; buttons: ('add' | 'notNow' | 'close')[] } {
  const disk = diskText(t, job.disk);
  const to = isolate(job.newName);
  const vars = { disk, to, until: isolate(job.until ? clock(job.until) : '?'), format: formatSaid(job.format), mount: isolate(job.mount ?? ''), names: job.missing.map(isolate).join(', ') };
  const say = (k: string) => t(`disks.erase.${k}`, vars);
  if (job.phase === 'refused') {
    const r = refusalText(t, job.code, job.data);
    return { lines: [r.text, ...(job.repeated ? [say('wontMend')] : [])], tone: 'bad', details: r.detail ?? null, add: null, buttons: ['close'] };
  }
  if (ACTIVE.includes(job.phase)) {
    const key = job.phase === 'looking' ? (job.sentence === 'looking' ? 'looking' : 'lookingUnseen') : job.phase;
    return { lines: [say(key), ...(job.startMeanwhile ? [say('startMeanwhile')] : [])], tone: 'wait', details: null, add: null, buttons: [] };
  }
  if (job.phase === 'done') {
    if (job.sentence === 'doneOtherMount' || job.addWhy === 'other_mount') return { lines: [say('doneOtherMount')], tone: 'ok', details: null, add: null, buttons: ['close'] };
    if (job.add) return { lines: [say('done')], tone: 'ok', details: null, add: job.add, buttons: ['add', 'notNow'] };
    // Not to be added right now. Under Stop everything: after everything is started again. Anything else that locks
    // the library's disks (a library move, a disk disconnected on purpose): its own sentence, which is true for it.
    if (!job.addWhy || job.addWhy === 'stop_everything_on') return { lines: [say('doneStopped')], tone: 'ok', details: null, add: null, buttons: ['close'] };
    return { lines: [say('done'), refusalText(t, job.addWhy).text], tone: 'ok', details: null, add: null, buttons: ['close'] };
  }
  if (job.phase === 'failed') {
    const key = ['failedInUse', 'failedNotAllowed', 'failedGone'].includes(job.sentence ?? '') ? job.sentence! : 'failed';
    return { lines: [say(key)], tone: 'bad', details: job.said, add: null, buttons: ['close'] };
  }
  if (job.phase === 'unknown') {
    // Another disk is missing from the Mac's list: that sentence alone (it says itself what the app will not do until
    // the Mac is restarted). Otherwise the one of the two that fits what the disk looks like now.
    const key = job.missing.length ? 'unknownOthers' : job.sentence === 'unknownUnchanged' ? 'unknownUnchanged' : 'unknown';
    return { lines: [say(key)], tone: 'unknown', details: job.said, add: null, buttons: ['close'] };
  }
  // A phase this page does not know (a newer Core): the general words, never a raw key.
  return { lines: [t('disks.err.otherPlain')], tone: 'bad', details: job.phase, add: null, buttons: ['close'] };
}

// ── "Remove it from Plex" on the sheet's refusal: Core's saved phase, and what the sheet says of it ──

/** Core's saved removal of a Plex folder (`plexRemove` of the erase's status; core/src/system/diskerase.ts). */
export interface PlexRemove {
  id: string;
  /** The disk's volume id and the folder the tap named. */
  key: string;
  folder: string;
  /** Whether the library was to get the library disk's folder first. */
  give: boolean;
  phase: 'working' | 'ended';
  end: string | null;
  why: string | null;
  /** For a library's only folder: its name, and the folder it can be given first (null: none). */
  library: string | null;
  canGive: string | null;
}

export function readPlexRemove(x: unknown): PlexRemove | null {
  const o = obj(x);
  const id = text(o?.id);
  const key = text(o?.key);
  const folder = text(o?.folder);
  if (!o || !id || !key || !folder || (o.phase !== 'working' && o.phase !== 'ended')) return null;
  return { id, key, folder, give: o.give === true, phase: o.phase, end: o.phase === 'ended' ? text(o.end) : null, why: text(o.why), library: text(o.library), canGive: text(o.canGive) };
}

/** Two volume ids name the same disk (the case of their letters does not count). */
export const sameDisk = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/**
 * What the sheet says of that removal, and the one step that goes on from it: `follow` (it still works: read again),
 * `look` (the folder is out: the disk is asked about again), `again` (the same tap once more), `give` (the owner's yes
 * to giving the library the library disk's folder first), `check` (he does something in Plex, then the disk is asked
 * about again), or none. Never "nothing was changed" for a Plex that did not answer: something may have been.
 */
export function plexRemoveView(t: Say, p: PlexRemove): { tone: 'wait' | 'ok' | 'bad'; lines: string[]; next: 'follow' | 'look' | 'again' | 'give' | 'check' | null } {
  const bad = (next: 'again' | 'give' | 'check' | null, ...lines: string[]) => ({ tone: 'bad' as const, lines, next });
  if (p.phase === 'working') return { tone: 'wait', lines: [t(p.give ? 'disks.erase.plexGiving' : 'disks.erase.plexRemoving')], next: 'follow' };
  if (p.end === 'done') return { tone: 'ok', lines: [t('disks.erase.plexRemoved')], next: 'look' };
  if (p.end === 'no_answer') return bad('again', t('disks.erase.plexNoAnswer'));
  if (p.end === 'busy') return bad('again', t('disks.erase.plexBusy'));
  if (p.end === 'not_connected') return bad(null, t('disks.erase.plexNotConnected'));
  if (p.end === 'left' && p.why === 'only_folder') {
    const only = t('disks.erase.plexOnly', { library: isolate(p.library ?? '?') });
    return p.canGive ? bad('give', only, t('disks.erase.plexOnlyGive', { folder: isolate(p.canGive) })) : bad('check', only, t('disks.erase.plexOnlyElse'));
  }
  if (p.end === 'left' && p.why === 'not_given') return bad('check', t('disks.erase.plexNotGiven'), t('disks.erase.plexOnlyElse'));
  if (p.end === 'left' && p.why === 'cut') return bad('again', t('disks.erase.plexCut'));
  if (p.end === 'left') return bad('again', t('disks.erase.plexKept'));
  // An end this page does not know (a newer Core): plain words, and the disk can be asked about again.
  return bad('check', t('disks.err.failed'));
}
