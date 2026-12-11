import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useLiveRead, usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import WaitingForViewing from './WaitingForViewing.tsx';
import { waitingIdsOf } from '../viewing.ts';
import { quietStatus } from '../quietall.ts';
import { candidateLine, connectWords, disconnectWords, downloadsHereKey, indexingSentences, indexingStopWords, isolate, rowActions, readUnmounted, refusalWords, size, unmountedLabel, unmountedRows, type UnmountedDisk } from '../diskguards.ts';
import { api } from '../api.ts';
import { eraseRow, jobActive, type Say } from '../diskerase.ts';
import DiskEraseSheet, { EraseJobCard, eraseStatus } from './DiskEraseSheet.tsx';
import MoveWaitLine, { isolated } from './MoveWaitLine.tsx';
import MoveAllCard, { type MoveAllView, type MoveBackOffer } from './MoveAllCard.tsx';
import PlexGoneFolders from './PlexGoneFolders.tsx';
import DiskRenameSheet from './DiskRenameSheet.tsx';
import { refusalText, renameLine, type RenameRow, type RenameView } from '../diskrename.ts';
import { DismissButton, useOutcomes } from './Outcome.tsx';
import { Named, NAME_MARK } from './Av1Note.tsx';

export interface LibDisk {
  slug: string;
  name: string;
  root: string;
  main: boolean;
  mounted: boolean;
  fsType: string | null;
  sizeBytes: number;
  freeBytes: number;
  hardlinks: boolean | null;
  /** Its own downloads (docs 6.25): 'off' | 'on' | 'closed' | 'draining', and why it is parked (null: not parked). */
  downloads?: string;
  parked?: string | null;
  movies: number;
  shows: number;
  itemsBytes: number;
}
interface MoveJob {
  id: string; kind: 'movie' | 'tv'; ids: number[]; titles: string[]; to: string; bytes: number; startedAt: number; finishedAt?: number; error?: string;
  /** Not a clean end: cut off by an engine restart (`left` items stayed on the old disk, `half` are in both places), or never begun. */
  problem?: 'interrupted' | 'not_started'; left?: number; half?: string[];
  /** Titles that could not be listed on their old disk again (they show as missing). */
  stuck?: string[];
  /** The name of the disk it went to, as Core says it (an older Core sends none). */
  toName?: string;
}
export interface DisksState {
  disks: LibDisk[];
  /**
   * `holdsLibrary`: its CineHarbor folder holds a library already (the old disk of a library move); `reason`: why Add
   * refuses it (Core's, null: it can be added), see `candidateView`. `erase`: the erase offered with the volume's id
   * (`{ key }`), or why it is not (`{ why }`); an older Core sends none, see `eraseRow`.
   */
  candidates: { name: string; mount: string; fsType: string | null; freeBytes: number; sizeBytes: number; holdsLibrary?: boolean; sameNameAs?: string | null; reason?: string | null; renameTo?: string | null; erase?: unknown }[];
  /**
   * The engines did not say just now what is on each disk: the counts are the ones last seen (`itemsSeenAt`), or, with
   * nothing seen yet (null), zeros that mean nothing. An older Core sends neither.
   */
  itemsNotKnown?: boolean;
  itemsSeenAt?: string | null;
  /** 'main', a disk's slug, or 'auto' (the disk with the most room at each new title). */
  newItemsDisk: string;
  /** In "Automatic": where the last new title went (an older Core sends none). */
  newItemsLast?: { slug: string; name: string; at: string; kind: 'movie' | 'tv' } | null;
  /** Stage (b) of the disk placement is on: new titles land on their own disk, and a disk's downloads can be stopped. */
  placementOpen?: boolean;
  moves: MoveJob[];
  /** Moves of titles that played when tapped: they wait for that viewing (an older Core sends none). */
  moveWaits?: { waiting: { id: string; kind: 'movie' | 'tv'; ids: number[]; to: string; tv: string | null; unknown?: boolean; starting?: number }[] };
  /** Core's own move-all (one title at a time) or its cancel; and whether a cancel is offered (an older Core sends neither). */
  moveAll?: MoveAllView | null;
  moveBackOffer?: MoveBackOffer | null;
  /** `stopping`: still on its way — the disk must not be unplugged yet. */
  disconnected: { slug: string; name: string; at: number; stage?: 'stopping' | 'stopped' } | null;
  /** A disconnect that did not work (kept for a while: the request itself may have been cut). */
  disconnectFailed?: { name: string; error: string; at: number } | null;
  /** A library disk's rename (its record, names only), and per row whether "Change name" can be tapped now. An older Core sends neither. */
  rename?: RenameView | null;
  renameRows?: RenameRow[];
}

/** A rename's line on its disk's row: how far it is, and the one or two buttons that go with it. `onDismiss`: an ended one's "×". */
function RenameStatus({ r, onChange, onDismiss }: { r: RenameView; onChange: () => void; onDismiss?: () => Promise<unknown> }) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const time = (ms: number) => new Date(ms).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
  const line = renameLine(t as never, r, time);
  if (!line.text) return null;
  const post = async (path: string, body: unknown) => {
    setBusy(true);
    setNote(null);
    const res = await fetch(`/api/library-disks/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    const b = (await res?.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!res?.ok || !b?.ok) setNote(refusalText(t as never, b?.error ?? 'not_answered', r, time));
    setBusy(false);
    onChange();
  };
  const tone = line.tone === 'ok' ? 'border-green-500/40 text-green-300' : line.tone === 'bad' ? 'border-amber-500/40 text-amber-300' : 'border-sky-500/40';
  return (
    <div className={`space-y-2 rounded-lg border p-2 text-xs ${tone}`} data-rename-line={r.phase}>
      <div className="flex items-start gap-1">
        <p className="min-w-0 flex-1">
          {line.tone === 'wait' ? '⏳ ' : ''}
          {line.text}
        </p>
        {onDismiss && <DismissButton what={`rename:${r.id}`} onDismiss={onDismiss} />}
      </div>
      {note && <p className="text-amber-300">{note}</p>}
      {(line.retry || line.ask) && (
        <div className="flex flex-wrap gap-2">
          {line.retry && (
            <button className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={busy} data-rename-retry onClick={() => void post('name/retry', { id: r.id })}>
              {t('libraryDisks.rename.retry')}
            </button>
          )}
          {line.ask && (
            <>
              <button className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={busy} data-rename-keep onClick={() => void post('name/answer', { id: r.id, keep: true })}>
                {t('libraryDisks.rename.keepWaiting')}
              </button>
              <button className="border-line rounded-lg border px-3 py-1 disabled:opacity-50" disabled={busy} data-rename-putback onClick={() => void post('name/answer', { id: r.id, keep: false })}>
                {t(r.phase === 'undoing' ? 'libraryDisks.rename.finishWithout' : 'libraryDisks.rename.putBack')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export { size };

/**
 * After "Remove from library": what is said of the disk's folders in Plex (Core's `plex`). Nothing when they all went,
 * when Plex had none, or when Plex is not connected; otherwise that some may still be listed there.
 */
export function plexLeftWords(plex: unknown): { key: string; vars?: Record<string, number> } | null {
  const p = plex && typeof plex === 'object' ? (plex as { outcome?: unknown; left?: unknown }) : null;
  if (p?.outcome === 'plex_no_answer') return { key: 'disks.removedPlexNoAnswer' };
  if (p?.outcome === 'partial' && typeof p.left === 'number' && p.left > 0) return { key: 'disks.removedPlexLeft', vars: { n: p.left } };
  return null;
}

/**
 * `waiting`: somebody watches, so (part of) the move was written down and starts by itself after the viewing.
 * `started`: something did start now (a move-all may start one kind and hold the other).
 * `next`: what comes next after Connect mounted a library disk (Core's answer: `reconnect` or `engines`).
 * `enginesStopped`: Connect mounted a library disk while another disk holds the library's path (Core's answer).
 */
export async function disksPost(path: string, body: unknown): Promise<{ ok: boolean; error?: string; waiting: string[]; started: boolean; titlesWait: number; next?: unknown; enginesStopped?: unknown; to?: unknown; plex?: unknown }> {
  const res = await fetch(`/api/library-disks/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).catch(() => null);
  // With no answer at all there is no body to read (it used to throw here, and the card stayed busy and silent).
  const b = (await res?.json().catch(() => ({}))) as { error?: string; jobs?: unknown; next?: unknown; enginesStopped?: unknown; to?: unknown; waitsForTitle?: unknown; plex?: unknown } | undefined;
  // No answer from CineHarbor itself: the request failed outright, or the tunnel answered for a Mac that is
  // restarting or out of reach (a 5xx with no error code of Core's, as `isNoAnswer` in api.ts reads it).
  const noAnswer = !res || (res.status >= 500 && !b?.error);
  const waiting = res?.ok ? waitingIdsOf(b) : [];
  // `waitsForTitle`: titles that play now wait for that viewing (a number from move-all, the wait itself from a move).
  const titlesWait = !res?.ok ? 0 : typeof b?.waitsForTitle === 'number' ? b.waitsForTitle : b?.waitsForTitle ? 1 : 0;
  const started = !!res?.ok && (Array.isArray(b) ? b.length > 0 : Array.isArray(b?.jobs) ? b.jobs.length > 0 : !waiting.length && !titlesWait);
  return { ok: !!res?.ok, error: res?.ok ? undefined : noAnswer ? 'not_answered' : (b?.error ?? 'failed'), waiting, started, titlesWait, next: res?.ok ? b?.next : undefined, enginesStopped: res?.ok ? b?.enginesStopped : undefined, to: res?.ok ? b?.to : undefined, plex: res?.ok ? b?.plex : undefined };
}

// Unicode "first strong isolate" and its end: a Latin disk name inside Hebrew text keeps the punctuation around it in place.
const ISOLATE = String.fromCharCode(0x2068);
const END_ISOLATE = String.fromCharCode(0x2069);
export const diskNames = (mounts: string[]) => mounts.map((m) => `${ISOLATE}${m.replace('/Volumes/', '')}${END_ISOLATE}`).join(', ');

/** An error code → our own words; an unknown one keeps its raw words apart, to be shown under the sentence. */
export const errParts = (t: TFunction, e?: string): { text: string; detail?: string } => {
  // Which words, with which name, is decided by `refusalWords` (tested in tools/shots/diskguards.test.mjs).
  const w = refusalWords(e, (key) => !!t(key, { defaultValue: '' }));
  if (w.detail) return { text: t(w.key), detail: w.detail };
  return { text: w.names ? `${t(w.key)} (${w.names})` : t(w.key, w.vars ?? {}) };
};

/** An engine's or macOS's own words, under our sentence on a left-to-right line of their own: inside a Hebrew
 *  sentence their words and brackets jump around. They still line up with the sentence above (right, in Hebrew). */
export function RawWords({ text }: { text?: string }) {
  return text ? (
    <span className="text-muted block text-xs break-words rtl:text-right" dir="ltr">
      {text}
    </span>
  ) : null;
}

/**
 * Library disks: each disk's space and what is on it, adding another disk, where new items go, moving
 * everything from one disk to another, and disconnecting a disk safely (e.g. to change its cable).
 */
/** macOS indexing (Spotlight) on the external disks: it slows copying and downloads; turned off with the Mac's password. */
function IndexingNotice() {
  const { t } = useTranslation();
  const [list, setList] = useState<{ name: string; indexing: 'on' | 'off' | 'unknown'; marker?: boolean }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; more?: string[]; detail?: string } | null>(null);
  const load = (): Promise<unknown> =>
    fetch('/api/library-disks/indexing')
      .then((r) => r.json())
      .then((l) => (Array.isArray(l) && setList(l), l))
      .catch(() => null);
  useEffect(() => {
    void load();
  }, []);
  const on = (list ?? []).filter((x) => x.indexing === 'on');
  if (!on.length && !msg) return null;
  const stop = async () => {
    setBusy(true);
    setMsg({ ok: true, text: t('disks.indexingWaiting') });
    const res = await fetch('/api/library-disks/indexing/stop', { method: 'POST' }).catch(() => null);
    const body: unknown = await res?.json().catch(() => null);
    const got = (body && typeof body === 'object' ? body : {}) as { ok?: boolean; error?: string };
    // Home did not answer (or the tunnel answered for it): it is not known whether indexing was stopped.
    const noAnswer = !res || (res.status >= 500 && !got.error);
    const r = { ok: !!got.ok, error: noAnswer ? 'not_answered' : (got.error ?? (got.ok ? undefined : 'failed')) };
    setBusy(false);
    // What did not work, in our words (macOS's own are in Core's log).
    // Read again first: which disks have the marker decides what is said of the ones macOS left on.
    const now = await load();
    const w = indexingStopWords(r.error, now ?? list);
    const [text, ...more] = w.lines.map((l) => t(l.key, l.disks ? { disks: l.disks } : {}));
    setMsg(r.ok ? { ok: true, text: t('disks.indexingOff') } : { ok: false, text, more, detail: w.detail });
  };
  return (
    <div className="space-y-2 rounded-lg border border-amber-500/40 p-3">
      {on.length > 0 && (
        <>
          {indexingSentences(on).map((x) => (
            <p key={x.key} className="text-amber-300">
              {t(x.key, { disks: x.disks })}
            </p>
          ))}
          <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={stop}>
            {t('disks.indexingStop')}
          </button>
          <p className="text-muted text-xs">{t('disks.indexingHelp')}</p>
        </>
      )}
      {msg && (
        <p className={`text-xs ${msg.ok ? 'text-green-400' : 'text-red-400'}`}>
          {msg.text}
          {msg.more?.map((line) => (
            <span key={line} className="mt-1 block">
              {line}
            </span>
          ))}
          <RawWords text={msg.detail} />
        </p>
      )}
      {msg && !msg.ok && (
        <div className="space-y-1 text-xs">
          <p>{t('disks.indexingManual')}</p>
          <button className="border-line rounded-lg border px-3 py-1" onClick={() => void fetch('/api/library-disks/indexing/settings', { method: 'POST' })}>
            {t('disks.indexingOpenSettings')}
          </button>
        </div>
      )}
    </div>
  );
}

export default function LibraryDisksPanel() {
  const { t } = useTranslation();
  const [tick, setTick] = useState(0);
  // What a tap changes on the Mac comes over the next minute (a disk mounts, the engines restart without a disk): the
  // card reads again at once after each action, then every few seconds for about a minute (liveread.ts). The owner,
  // Nov 23: after Remove, Connect and an erase he had to leave Settings and come back to see the new state.
  const list = useLiveRead((signal) => fetch('/api/library-disks', { signal }).then((r) => (r.ok ? (r.json() as Promise<DisksState>) : Promise.reject(new Error(String(r.status))))), 15_000);
  const s = list.data;
  // Disks that are plugged in and not mounted: each read starts a few programs on the Mac, so it is asked less often
  // (Core shares one read for 15 s between devices), and again after every action here.
  const um = useLiveRead((signal) => fetch('/api/library-disks/unmounted', { signal }).then((r) => r.json()).then(readUnmounted), 30_000);
  const unmounted = um.data;
  // A rename that ended is said on its row for a day, or until the owner hides it (kept by Core, for every device).
  const outcomes = useOutcomes();
  const refresh = () => {
    list.refresh();
    um.refresh();
    setTick((x) => x + 1);
  };
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; detail?: string } | null>(null);
  /** Per disk: where to move everything on it. */
  const [moveTo, setMoveTo] = useState<Record<string, string>>({});
  // A move tapped while somebody watches waits, and starts by itself after the viewing.
  const [held, setHeld] = useState<string[]>([]);
  const [heldTick, setHeldTick] = useState(0);
  // The erase's record (what runs, or how the last one ended): read often while the card is open, since it is what the
  // owner waits for. An older Core has no such answer: no card.
  // A read that got no answer leaves the card as it was (it is neither "no erase" nor an error line).
  const erase = usePoll(() => eraseStatus().then((x) => (x.answered ? x.job : Promise.reject(new Error('not answered')))), 5_000, [tick]);
  const job = erase.data;
  // An erase that ended changed the disks: read them again (the erase sheet's end).
  const jobEnd = job && !jobActive(job) ? `${job.id}:${job.phase}` : null;
  // (Not for an erase that had ended before the card opened: the card's first read is fresh already.)
  const seenEnd = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (erase.data === null && seenEnd.current === undefined) return;
    if (jobEnd && seenEnd.current !== undefined && jobEnd !== seenEnd.current) {
      list.refresh();
      um.refresh();
    }
    seenEnd.current = jobEnd;
  }, [jobEnd, erase.data === null]);
  /** The row whose "Change name" sheet is open, a new sheet for each opening. */
  const [renameFor, setRenameFor] = useState<{ slug: string; uuid: string; name: string; n: number } | null>(null);
  /** The row whose erase sheet is open (its `erase.key`), a new sheet for each opening. */
  const [eraseFor, setEraseFor] = useState<{ key: string; n: number } | null>(null);
  /** The row whose "Only here (instead of automatic)" question is open (in the row, under its buttons). */
  const [onlyHereFor, setOnlyHereFor] = useState<string | null>(null);

  const err = (e?: string) => errParts(t, e);
  const act = async (path: string, body: unknown, confirmText?: string, done?: string) => {
    if (confirmText && !(await askConfirm(confirmText))) return;
    setBusy(true);
    setMsg(null);
    const r = await disksPost(path, body);
    // Held for a viewing: "the move started" would not be true (a kind that did start is still said).
    // Some titles play now: what moves is said together with how many wait for their viewing.
    // A disk removed while Plex did not take all its folders out: said, never hidden.
    const left = r.ok ? plexLeftWords(r.plex) : null;
    setMsg(r.ok ? (r.titlesWait ? { ok: true, text: t(r.started ? 'disks.moveSomeWait' : 'disks.moveAllWait', { n: r.titlesWait }) } : left ? { ok: false, text: `${done ?? ''} ${t(left.key, left.vars ?? {})}`.trim() } : done && r.started ? { ok: true, text: done } : null) : { ok: false, ...err(r.error) });
    if (r.waiting.length) (setHeld(r.waiting), setHeldTick((x) => x + 1));
    setBusy(false);
    refresh();
  };

  /**
   * "Connect": mounts the disk whose volume id this row showed. Core reads the Mac's list again; a library disk is
   * mounted too, and Core says what comes next (`next`), or that the engines are still stopped (`enginesStopped`).
   */
  const connect = async (d: UnmountedDisk) => {
    const name = isolate(d.name ?? unmountedLabel(d).what);
    setBusy(true);
    // It can take the Mac up to a minute: said while it runs.
    setMsg({ ok: true, text: t('disks.connecting', { name }) });
    const r = await disksPost('connect', { uuid: d.uuid });
    // A library disk mounted by it says what comes next (Core's `next`), or that the engines are still stopped.
    const w = connectWords(r.ok ? undefined : r.error, r.next, r.enginesStopped);
    setMsg({ ok: r.ok, text: t(w.key, { name }) + (w.more ? t(w.more) : ''), detail: w.detail });
    setBusy(false);
    refresh();
  };

  /**
   * "Rename it" for a disk that bears the library disk's name: Core reads its id at the tap and renames it only when it
   * is known to be none of the library's disks, and only to the name this row offered (`to`); then the list is read
   * again (after a refusal too: the row then offers the name that is free now).
   */
  const renameTwin = async (mount: string, to: string) => {
    setBusy(true);
    setMsg(null);
    const r = await disksPost('rename', { mount, to });
    setMsg(r.ok && typeof r.to === 'string' ? { ok: true, text: t('disks.renamedTwin', { to: isolate(r.to) }) } : { ok: false, ...err(r.ok ? 'failed' : r.error) });
    setBusy(false);
    refresh();
  };

  /** The one button after an erase: the usual Add, with the mount AND the id of the very volume that was made. */
  const addErased = async (add: { mount: string; uuid: string }, name: string) => {
    setBusy(true);
    setMsg(null);
    const r = await disksPost('add', add);
    setMsg(r.ok ? { ok: true, text: t('disks.added', { name }) } : { ok: false, ...err(r.error) });
    setBusy(false);
    // What was said is in the card: the sheet, if open, gives way to it.
    setEraseFor(null);
    refresh();
  };
  /** "OK" / "Not now" on an erase that ended: Core forgets the card (never a running one). */
  const closeErase = async (id: string) => {
    setBusy(true);
    await disksPost('erase/close', { id });
    setBusy(false);
    setEraseFor(null);
    refresh();
  };
  const eraseCard = job && <EraseJobCard job={job} busy={busy} onAdd={(add) => void addErased(add, job.newName)} onClose={() => void closeErase(job.id)} />;

  if (!s?.disks) return null;
  // Nothing was ever said of what is on each disk: a zero then is not "empty" (no count, and no "remove this empty disk").
  const countsUnknown = !!s.itemsNotKnown && !s.itemsSeenAt;
  const running = s.moves.filter((m) => !m.finishedAt);
  // A move-all of Core's own (or its cancel) that has not ended: no second one, and no disk removed meanwhile.
  const runGoing = !!s.moveAll && s.moveAll.stage !== 'done';
  // Which ended moves are still said is Core's decision (`shownMoves`: not one a cancel brought back, not one to a disk
  // that left the library, not one the owner closed): the page shows the last three of what Core sends.
  const recent = s.moves.filter((m) => m.finishedAt).slice(-3);
  const nameOf = (slug: string) => s.disks.find((d) => d.slug === slug)?.name ?? slug;
  /** The disk of a move's line, by its name (Core's `toName`), set apart from the Hebrew around it. */
  const moveDisk = (m: MoveJob) => isolate(m.toName ?? nameOf(m.to));

  return (
    <div className="bg-panel border-line space-y-4 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t(s.placementOpen ? 'disks.helpOwnDisk' : 'disks.help')}</p>
      <IndexingNotice />

      {s.disconnected &&
        (s.disconnected.stage === 'stopping' ? (
          // Still on its way: no "connected" button yet, and a clear "not yet".
          <p className="rounded-lg border border-amber-500/40 p-3 text-amber-300">⏳ {t('disks.disconnecting', { name: s.disconnected.name })}</p>
        ) : (
          <div className="space-y-2 rounded-lg border border-amber-500/40 p-3 text-amber-300">
            <p>{t('disks.disconnectedNow', { name: s.disconnected.name })}</p>
            <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => act('reconnect', {}, undefined, t('disks.reconnected'))}>
              {t('disks.reconnect')}
            </button>
          </div>
        ))}
      {!s.disconnected && s.disconnectFailed && !msg && (
        <p className="text-xs text-red-400">
          <bdi>{s.disconnectFailed.name}</bdi>: {err(s.disconnectFailed.error).text}
          <RawWords text={err(s.disconnectFailed.error).detail} />
        </p>
      )}

      {s.itemsNotKnown && s.itemsSeenAt && <p className="text-muted text-sm" data-not-known="items">{t('media.listFromBefore')}</p>}
      {s.disks.length > 1 && (
        <div className="space-y-1 text-xs" data-new-items={s.newItemsDisk === 'auto' ? 'auto' : 'fixed'}>
          {s.newItemsDisk === 'auto' ? (
            <>
              <p className="text-green-300">{t(s.placementOpen ? 'disks.autoOnOwnDisk' : 'disks.autoOn')}</p>
              {s.newItemsLast && (
                <p className="text-muted">
                  {t('disks.autoLast')} <bdi>{s.newItemsLast.name}</bdi>
                </p>
              )}
            </>
          ) : (
            <button className="text-accent underline disabled:opacity-50" disabled={busy} onClick={() => act('new-items', { slug: 'auto' })}>
              {t('disks.sendNewAuto')}
            </button>
          )}
        </div>
      )}
      <ul className="space-y-2">
        {s.disks.map((d) => {
          const usedPct = d.sizeBytes ? Math.round(((d.sizeBytes - d.freeBytes) / d.sizeBytes) * 100) : 0;
          // This disk's rename: running or waiting for the owner, or ended in the last day and not hidden.
          const renameEnded = !!s.rename && ['done', 'undone'].includes(s.rename.phase);
          const rn = s.rename && s.rename.which === d.slug && s.rename.phase !== 'idle' && (!renameEnded || outcomes.shown(`rename:${s.rename.id}`, s.rename.endedAt ?? s.rename.phaseAt)) ? s.rename : null;
          const renameBusy = !!s.rename && !['idle', 'done', 'undone'].includes(s.rename.phase);
          // A Core that has not opened the rename yet says so for every row: no button, no reason line.
          const rr = s.renameRows?.find((x) => x.slug === d.slug && x.why !== 'not_open_yet');
          const low = d.mounted && d.freeBytes < 100e9;
          return (
            <li key={d.slug} className="border-line space-y-1.5 rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <bdi className="font-medium">{d.name}</bdi>
                {d.main && <span className="bg-line rounded px-1.5 py-0.5 text-xs">{t('disks.main')}</span>}
                {s.newItemsDisk === d.slug && <span className="rounded bg-green-500/15 px-1.5 py-0.5 text-xs text-green-300">{t('disks.newHere')}</span>}
                {!d.mounted && <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-xs text-red-300">{t('disks.notConnected')}</span>}
                <span className="text-muted text-xs" dir="ltr">{d.fsType ?? '?'}</span>
              </div>
              {d.mounted && (
                <>
                  <div className="bg-bg h-1.5 overflow-hidden rounded-full">
                    <div className={`h-full ${low ? 'bg-red-400' : 'bg-accent'}`} style={{ width: `${usedPct}%` }} />
                  </div>
                  <p className={`text-xs ${low ? 'text-red-300' : 'text-muted'}`}>{t('disks.space', { free: size(d.freeBytes), total: size(d.sizeBytes) })}</p>
                  <p className="text-muted text-xs">{countsUnknown ? t('offline.unknownNow') : t('disks.items', { movies: d.movies, shows: d.shows, size: size(d.itemsBytes) })}</p>
                </>
              )}
              {downloadsHereKey(d) && <p className="text-muted text-xs">{t(downloadsHereKey(d)!)}</p>}
              <div className="flex flex-wrap gap-3 text-xs">
                {/* In stage (b) only a disk that takes downloads can be chosen: another would be passed over at each add. */}
                {s.newItemsDisk !== d.slug && d.mounted && (!s.placementOpen || d.main || (d.downloads === 'on' && !d.parked)) &&
                  (s.newItemsDisk === 'auto' ? (
                    // While new items are Automatic, one disk takes its place: said on the button, and asked first.
                    <button className="text-accent underline disabled:opacity-50" disabled={busy} data-only-here={d.slug} onClick={() => setOnlyHereFor(d.slug)}>
                      {t('disks.onlyHere')}
                    </button>
                  ) : (
                    <button className="text-accent underline disabled:opacity-50" disabled={busy} onClick={() => act('new-items', { slug: d.slug })}>
                      {t('disks.sendNewHere')}
                    </button>
                  ))}
                {s.placementOpen && !d.main && (d.downloads === 'on' || d.downloads === 'closed') && (
                  <button
                    className="text-muted underline disabled:opacity-50"
                    disabled={busy}
                    data-stop-downloads={d.slug}
                    onClick={async () => {
                      if (!(await askConfirm(t('disks.stopDownloadsAsk', { name: isolate(d.name) })))) return;
                      setBusy(true);
                      setMsg(null);
                      const r = await fetch(`/api/disks/${encodeURIComponent(d.slug)}/downloads/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
                      const b = (await r?.json().catch(() => ({}))) as { error?: string } | undefined;
                      setMsg(r?.ok ? { ok: true, text: t('disks.stopDownloadsDone', { name: isolate(d.name) }) } : { ok: false, ...err(b?.error ?? (r ? undefined : 'unreachable')) });
                      setBusy(false);
                      refresh();
                    }}
                  >
                    {t('disks.stopDownloads')}
                  </button>
                )}
                {d.mounted && !s.disconnected && (
                  <button
                    className="text-muted underline disabled:opacity-50"
                    disabled={busy || running.length > 0}
                    onClick={async () => {
                      // How many private site downloads still have to keep sharing: nothing is shared while the disk is
                      // out. (Asked for a few seconds at most; when it cannot be told, the question says so.)
                      setBusy(true);
                      const limit = new Promise<null>((r) => setTimeout(() => r(null), 8000));
                      // Whether this row's disk only holds the library disk's place (the engines' status says it): then
                      // the owner connects nothing again, and the words say what comes next.
                      const [q, engines] = await Promise.all([Promise.race([quietStatus().catch(() => null), limit]), Promise.race([api.stackStatus().catch(() => null), limit])]);
                      setBusy(false);
                      const words = disconnectWords(engines, q?.owing?.length, d);
                      const say = (parts: { key: string; vars: Record<string, string | number> }[]) => parts.map((w) => t(w.key, w.vars)).join('');
                      await act('disconnect', { slug: d.slug }, say(words.ask), say(words.done));
                    }}
                  >
                    {t('disks.disconnect')}
                  </button>
                )}
                {rr && !renameBusy && (
                  <button
                    className="text-muted underline disabled:opacity-50"
                    disabled={busy || !rr.canRename}
                    data-rename-open={d.slug}
                    // A row whose id was not read just now (a sleeping disk) has none: Core reads it at the tap.
                    onClick={() => setRenameFor({ slug: d.slug, uuid: rr.uuid ?? '', name: d.name, n: Date.now() })}
                  >
                    {t('libraryDisks.rename.button')}
                  </button>
                )}
              </div>
              {onlyHereFor === d.slug && s.newItemsDisk === 'auto' && (
                <div role="alertdialog" aria-labelledby={`only-here-${d.slug}`} className="border-accent/40 bg-bg space-y-2 rounded-lg border p-2.5 text-sm" data-only-here-ask={d.slug}>
                  <p id={`only-here-${d.slug}`}>
                    <Named text={t('disks.onlyHereAsk', { name: NAME_MARK })} name={d.name} />
                  </p>
                  <div className="flex flex-wrap justify-end gap-2">
                    <button className="border-line text-muted rounded-lg border px-3 py-1.5" onClick={() => setOnlyHereFor(null)}>
                      {t('common.cancel')}
                    </button>
                    <button
                      className="bg-accent rounded-lg px-3 py-1.5 font-medium text-black disabled:opacity-50"
                      disabled={busy}
                      onClick={() => {
                        setOnlyHereFor(null);
                        void act('new-items', { slug: d.slug });
                      }}
                    >
                      {t('disks.onlyHereYes')}
                    </button>
                  </div>
                </div>
              )}
              {rr && !renameBusy && !rr.canRename && rr.why && <p className="text-muted text-xs" data-rename-why={rr.why}>{t('libraryDisks.rename.cannotNow', { why: refusalText(t as never, rr.why) })}</p>}
              {rn && <RenameStatus r={rn} onChange={refresh} onDismiss={renameEnded ? () => outcomes.dismiss(`rename:${rn.id}`, rn.endedAt ?? rn.phaseAt) : undefined} />}
              {/* Everything on this disk to another one. */}
              {d.mounted && d.movies + d.shows > 0 && !runGoing && s.disks.some((o) => o.slug !== d.slug && o.mounted) && (
                <div className="space-y-1 text-xs">
                  <div className="text-muted">{t('disks.moveAllFrom')}</div>
                  <div className="flex items-center gap-2">
                  <select
                    className="bg-bg border-line min-w-0 flex-1 rounded-lg border px-2 py-1 sm:w-64 sm:flex-none"
                    value={moveTo[d.slug] ?? ''}
                    onChange={(e) => setMoveTo((x) => ({ ...x, [d.slug]: e.target.value }))}
                    aria-label={t('disks.moveAllFrom')}
                  >
                    <option value="">{t('disks.to')}</option>
                    {s.disks.filter((o) => o.slug !== d.slug && o.mounted).map((o) => (
                      <option key={o.slug} value={o.slug} disabled={o.freeBytes < d.itemsBytes + 30e9}>
                        {o.name} ({size(o.freeBytes)} {t('common.free')})
                      </option>
                    ))}
                  </select>
                  <button
                    className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 whitespace-nowrap disabled:opacity-50"
                    disabled={busy || !moveTo[d.slug] || runGoing}
                    onClick={() =>
                      act('move-all', { from: d.slug, to: moveTo[d.slug] }, t('disks.confirmMoveAll', { from: d.name, to: nameOf(moveTo[d.slug]), size: size(d.itemsBytes) }), t('disks.moveStarted'))
                    }
                  >
                    {t('disks.moveAll')}
                  </button>
                  </div>
                </div>
              )}
              {/* An empty extra disk: out of the library, and ejected so it can be unplugged. */}
              {!d.main && (
                countsUnknown ? null : d.movies + d.shows === 0 && !running.length && !runGoing ? (
                  <button
                    className="border-line rounded-lg border px-3 py-1 text-xs disabled:opacity-50"
                    disabled={busy}
                    onClick={() => act('remove', { slug: d.slug, eject: d.mounted }, t('disks.confirmRemove', { name: d.name }), t('disks.removed', { name: d.name }))}
                  >
                    {d.mounted ? t('disks.removeEject') : t('disks.remove')}
                  </button>
                ) : (
                  <p className="text-muted text-xs">{running.length || runGoing ? t('disks.removeAfterMove') : t('disks.removeHint')}</p>
                )
              )}
              {d.main && s.disks.length > 1 && <p className="text-muted text-xs">{t('disks.mainHint')}</p>}
            </li>
          );
        })}
      </ul>

      {renameFor && <DiskRenameSheet key={renameFor.n} slug={renameFor.slug} uuid={renameFor.uuid} name={renameFor.name} onClose={() => setRenameFor(null)} onStarted={refresh} />}
      <PlexGoneFolders />
      <MoveAllCard run={s.moveAll} offer={s.moveBackOffer} onChange={() => refresh()} say={err} />
      {running.length > 0 && (
        <div className="space-y-1 rounded-lg border border-sky-500/40 p-3">
          {running.map((m) => (
            <p key={m.id}>
              ⏳ {t('disks.moving', { n: m.ids.length, to: nameOf(m.to), size: size(m.bytes) })}
              <span className="text-muted block text-xs" dir="auto">{m.titles.slice(0, 3).join(', ')}{m.titles.length > 3 ? '…' : ''}</span>
            </p>
          ))}
          <p className="text-muted text-xs">{t('disks.movingHelp')}</p>
        </div>
      )}
      {(s.moveWaits?.waiting ?? []).map((w) => (
        <MoveWaitLine key={w.id} wait={{ id: w.id, tv: w.tv, unknown: w.unknown, starting: !!w.starting }} head={t('disks.moveWaitLine', { n: w.ids.length, to: isolated(nameOf(w.to)) })} onDone={() => refresh()} />
      ))}
      <WaitingForViewing
        textKey="disks.moveWaitsViewing"
        match={(w) => w.job === 'move'}
        known={held}
        tick={heldTick}
        detail={(w) => (w.n && w.to ? t('viewing.job.moveWhat', { n: w.n, to: nameOf(w.to) }) : null)}
        onChange={() => refresh()}
      />
      {recent.map((m) => (
        // Each line can be closed: the close is saved by Core, so it stays closed after a restart and on the other device.
        <div key={m.id} className="flex items-start gap-1" data-move-line={m.id}>
          <p className={`min-w-0 flex-1 text-xs ${m.error || m.problem ? 'text-red-300' : 'text-green-400'}`} dir="auto">
            {m.problem ? (
              <>
                ✗ {t(m.problem === 'not_started' ? 'disks.moveNotStarted' : 'disks.moveCut', { to: moveDisk(m) })}
                {m.problem === 'interrupted' && !!m.left && <> {t('disks.moveCutLeft', { n: m.left })}</>}
                {!!m.half?.length && (
                  <>
                    {' '}
                    {t('disks.moveCutHalf')} <bdi>{m.half.join(', ')}</bdi>.
                  </>
                )}
                {!!m.stuck?.length && (
                  <>
                    {' '}
                    {t('disks.moveCutStuck')} <bdi>{m.stuck.join(', ')}</bdi>.
                  </>
                )}
                {m.error && (
                  <>
                    {' '}
                    {t('disks.moveEngineSaid')}
                    <RawWords text={m.error} />
                  </>
                )}
              </>
            ) : m.error ? (
              <>
                ✗ {t('disks.moveFailed', { to: moveDisk(m) })}
                <RawWords text={m.error} />
              </>
            ) : (
              `✓ ${t('disks.moved', { n: m.ids.length, to: moveDisk(m) })}`
            )}
          </p>
          <button className="text-muted -mt-1 shrink-0 px-2 py-1 text-xs disabled:opacity-50" disabled={busy} aria-label={t('disks.moveLineClose')} title={t('disks.moveLineClose')} onClick={() => act('move/close', { id: m.id })}>
            ✕
          </button>
        </div>
      ))}

      {/* A disk being erased, or how the last erase ended: what Core's record says, with its buttons. */}
      {job && <div className={`rounded-lg border p-3 ${jobActive(job) ? 'border-sky-500/40' : job.phase === 'done' ? 'border-green-500/40' : 'border-amber-500/40'}`}>{eraseCard}</div>}
      {eraseFor && (
        <DiskEraseSheet
          key={eraseFor.n}
          diskKey={eraseFor.key}
          job={job}
          card={eraseCard}
          reloadJob={async () => {
            // A read that got no answer changes nothing in the card: it says so to the sheet.
            const now = await eraseStatus();
            if (now.answered) erase.apply(now.job);
            return now;
          }}
          onChanged={() => refresh()}
          onClose={() => setEraseFor(null)}
        />
      )}

      <div className="space-y-2">
        <h3 className="font-medium">{t('disks.addTitle')}</h3>
        {s.candidates.length ? (
          s.candidates.map((c) => (
            <div key={c.mount} className="flex flex-wrap items-center gap-2">
              <div className="min-w-0">
                <bdi className="block break-words">{c.name}</bdi>
                <span className="text-muted text-xs">
                  <bdi dir="ltr">{c.fsType ?? '?'}</bdi> · <bdi dir="ltr">{size(c.freeBytes)}</bdi> {t('common.free')}
                </span>
              </div>
              {/* The row's buttons are the ones the helper lists: Add, or "Rename it" for a disk that bears the library
                  disk's name (renamed first, never erased or added by name). */}
              {rowActions(c).map(
                (a) =>
                  a.kind === 'add' &&
                  !eraseRow(t as Say, c).noAdd && (
                    <button key="add" className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={busy} onClick={() => act('add', { mount: c.mount }, t('disks.confirmAdd', { name: c.name }), t('disks.added', { name: c.name }))}>
                      {t('disks.add')}
                    </button>
                  ),
              )}
              {/* Why it cannot be added, in place of Add: the library's own disk under another name, a disk the Mac did
                  not name, a copy of a library (the old disk of a library move), a disk named like a library disk. */}
              {candidateLine(c).words && <span className="w-full text-xs text-amber-300">{t(candidateLine(c).words!.key, candidateLine(c).words!.vars)}</span>}
              {rowActions(c).map(
                (a) =>
                  a.kind === 'rename' && (
                    <button key="rename" className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={busy} onClick={() => renameTwin(c.mount, a.to)}>
                      {t('disks.renameTwin', { to: isolate(a.to) })}
                    </button>
                  ),
              )}
              {candidateLine(c).exfatNote && <span className="w-full text-xs text-amber-300">{t('disks.exfatNote')}</span>}
              {/* The erase: its button on a row Core offers it for (with the id Core gave), or why there is none. */}
              {eraseRow(t as Say, c).words && <span className="w-full text-xs text-amber-300">{eraseRow(t as Say, c).words}</span>}
              {eraseRow(t as Say, c).key && (
                <button className="border-line shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={busy} onClick={() => setEraseFor((x) => ({ key: eraseRow(t as Say, c).key!, n: (x?.n ?? 0) + 1 }))}>
                  {t('disks.erase.button')}
                </button>
              )}
            </div>
          ))
        ) : (
          <p className="text-muted text-xs">{t('disks.noCandidates')}</p>
        )}
      </div>

      {!!unmounted?.length && (
        <div className="space-y-2">
          <h3 className="font-medium">{t('disks.unmountedTitle')}</h3>
          {/* Every Connect is disabled while the panel is busy (a connect runs: one at a time). */}
          {unmountedRows(unmounted, busy).map((r) => (
            <div key={r.disk.uuid} className="flex flex-wrap items-center gap-2">
              <div className="min-w-0">
                {r.name ? <bdi className="block break-words">{r.name}</bdi> : <bdi className="block rtl:text-right" dir="ltr">{r.what}</bdi>}
                {r.name && <bdi className="text-muted block text-xs rtl:text-right" dir="ltr">{r.what}</bdi>}
              </div>
              <button className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={r.disabled} onClick={() => connect(r.disk)}>
                {t('disks.connect')}
              </button>
            </div>
          ))}
        </div>
      )}

      {msg && (
        <p className={`text-xs ${msg.ok ? 'text-green-400' : 'text-red-400'}`}>
          {msg.text}
          <RawWords text={msg.detail} />
        </p>
      )}
    </div>
  );
}
