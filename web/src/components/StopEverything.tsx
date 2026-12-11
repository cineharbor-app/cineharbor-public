import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { sites } from '../sites/index.ts';
import ReleaseName from './ReleaseName.tsx';
import { diskNames, errParts, RawWords } from './LibraryDisksPanel.tsx';
import { breakLines, cancellingLine, NAME, nothingOwedLine, plain, quietEvery, quietStatus, settlingLine, shortBreak, shortOffer, shortQuestion, toneOf, turnedBackLine, whenText, type QuietStatus, type Said } from '../quietall.ts';

/** Core's "Stop everything" status, asked as often as `quietEvery` says for the place (Home: `home`). */
export function useQuietAll(home = false) {
  const [every, setEvery] = useState(() => quietEvery(undefined, home));
  const poll = usePoll(quietStatus, every);
  const next = quietEvery(poll.data?.phase, home);
  useEffect(() => setEvery(next), [next]);
  return poll;
}

/** Settings: the card, always (its Stop button is here only). */
export function StopEverything() {
  const { data, reload } = useQuietAll();
  return <StopEverythingCard s={data} reload={reload} />;
}

/** The colour of the card's state on Home (`toneOf`). */
const TONE = { green: 'border-green-500/50 bg-green-500/5', red: 'border-red-500/50 bg-red-500/5', amber: 'border-amber-500/50 bg-amber-500/5' };

/** A sentence of the card, a torrent's name in it isolated left to right (it wraps at its dots and dashes). */
function SaidText({ x }: { x: Said }) {
  const [before, after] = x.text.split(NAME);
  if (after === undefined || !x.name) return <>{plain(x)}</>;
  return (
    <>
      {before}
      <bdi dir="ltr">
        {x.name.split(/([._-])/).map((part, i) => (
          <Fragment key={i}>
            {part}
            {i % 2 === 1 && <wbr />}
          </Fragment>
        ))}
      </bdi>
      {after}
    </>
  );
}

/**
 * "Stop everything" to unplug the disks: after the private sites' minimum seeding the engines and Plex stop and the
 * disks are ejected; "Start everything again" brings it all back. Stopping and starting take minutes and
 * run in Core's background: the requests answer at once and this card follows the phase. One card in two
 * places: in Settings always, and at the top of Home (`home`) while it is anything but idle, in the colour of
 * its state, so the owner sees it where he looks first (the Stop button itself is only reached from Settings).
 * While a private site is still owed seeding it offers a second way, the short break: everything stops at once, without
 * waiting for the private sites, and the card says by when everything must be started again (red in its last hour and after).
 */
export function StopEverythingCard({ s, reload, home = false }: { s: QuietStatus | null; reload: () => void; home?: boolean }) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ text: string; detail?: string } | null>(null);
  // An error belongs to the phase it was answered in.
  useEffect(() => setErr(null), [s?.phase]);
  if (!s?.phase || (home && s.phase === 'idle')) return null;
  const known: Record<string, string> = {
    move_running: t('quiet.errMove'),
    host_switch_running: t('quiet.errHostSwitch'),
    organize_running: t('move.err.organize_running'),
    // A stop would eject the disks under the Mac's tool: not while a disk is being erased.
    disk_erase_running: t('disks.err.disk_erase_running'),
    disk_not_connected: t('quiet.errDisk'),
    disk_other_name: t('quiet.errOtherName'),
    wrong_disk: t('quiet.errWrongDisk'),
    busy_stopping: t('quiet.errStopping'),
    busy_starting: t('quiet.starting'),
    engines_not_ready: t('quiet.errEngines'),
    disk_disconnected: t('quiet.errDiskDisconnected'),
    short_no_time: t('quiet.errNoTime'),
  };
  // "disk_not_connected: Extra" → the text, then which disk.
  const errorText = (e: string) => {
    const [code, detail] = e.split(': ');
    return known[code] ? { text: `${known[code]}${detail ? ` (${diskNames(detail.split(', '))})` : ''}` } : errParts(t, e);
  };
  const post = async (path: 'start' | 'resume', confirmText?: string, body: Record<string, unknown> = {}) => {
    if (confirmText && !(await askConfirm(confirmText))) return;
    setBusy(true);
    setErr(null);
    const res = await fetch(`/api/quiet-all/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    const b = (await res?.json().catch(() => ({}))) as { error?: string };
    if (!res) setErr({ text: t('quiet.errNoAnswer') });
    else if (!res.ok) setErr(errorText(b.error ?? 'failed'));
    setBusy(false);
    reload();
  };
  // 2.5 hours, 40 hours, 45 minutes.
  const span = (minutes: number) => (minutes >= 600 ? t('quiet.hours', { n: Math.round(minutes / 60) }) : minutes >= 90 ? t('quiet.hours', { n: (minutes / 60).toFixed(1) }) : t('quiet.minutes', { n: Math.max(2, minutes) }));
  // When the last one is done: a day and an hour (each row below keeps how long it has left).
  const when = whenText(s.owing[0]?.minutesLeft ?? 0, new Date(), t, i18n.language);
  // One downloaded in part owes seeding until ratio 1:1: no time can be promised (it comes first in the list).
  const part = !!s.owing[0]?.untilRatio;
  const others = (s.connected ?? []).filter((m) => !(s.notEjected ?? []).includes(m));
  // The short break: what it offers (idle, an ordinary wait), its lines once chosen, and why one did not begin.
  const now = new Date();
  const offer = shortOffer(s, now, t, i18n.language);
  const chosen = shortBreak(s);
  const brk = breakLines(s, now, t, i18n.language);
  const back = turnedBackLine(s, now, t, i18n.language);
  const checkingFiles = settlingLine(s, t);
  // Nothing owed in the list: why the wait goes on, or (idle) what pressing would do now.
  const noneOwed = nothingOwedLine(s, t);
  // The question says, and sends back, the very time this card shows (not one a later poll brings).
  const askShort = (by: number) => post('start', shortQuestion(by, s.reminder, new Date(), t, i18n.language), { short: true, shownBy: by });
  const timeLine = brk?.time && (
    <p className={`text-xs ${brk.red ? 'text-red-400' : 'text-amber-300'}`}>
      <SaidText x={brk.time} />
    </p>
  );
  // Why it cannot be started now, or why the wait is not moving on.
  const blockedText = s.blocked === 'engines_not_ready' ? t('quiet.errEngines') : s.blocked === 'organize_running' ? t('move.err.organize_running') : s.blocked === 'disk_erase_running' ? t('disks.err.disk_erase_running') : s.blocked === 'host_switch_running' ? t('quiet.errHostSwitch') : s.blocked ? t('quiet.errMove') : null;
  return (
    <div className={`space-y-2 rounded-xl border p-4 text-sm ${home ? `mb-4 ${TONE[toneOf(s, now)]}` : 'bg-panel border-line'}`}>
      {/* On Home the card stands alone: its name, as Settings gives it above the card. */}
      {home && <h2 className="font-medium">🔌 {t('quiet.title')}</h2>}
      {back && (
        <p className="text-xs text-amber-300">
          <SaidText x={back} />
        </p>
      )}
      {s.phase === 'idle' && (
        <>
          <p className="text-muted">{t('quiet.help')}</p>
          {offer ? (
            // Something is owed: two ways, each with its line under it. The short break is never the accent colour.
            <div className="space-y-3">
              <div className="space-y-1">
                <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-50" disabled={busy || !!s.blocked} onClick={() => post('start', t('quiet.confirm'))}>
                  {t('quiet.start')}
                </button>
                {!s.blocked && <p className="text-muted text-xs">{part ? t('quiet.ifNowPart', { n: s.owing.length }) : t('quiet.ifNow', { n: s.owing.length, when })}</p>}
              </div>
              <div className="space-y-1">
                <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-50" disabled={busy || !!s.blocked || !('by' in offer)} onClick={() => 'by' in offer && askShort(offer.by)}>
                  {t('quiet.short.button')}
                </button>
                {!s.blocked && (
                  <p className={`text-xs ${'off' in offer ? 'text-amber-300' : 'text-muted'}`}>
                    <SaidText x={'off' in offer ? offer.off : offer.line} />
                  </p>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* "Nothing owed" speaks of a private site's torrents: with no site installed (the public copy) it is not said. */}
              {!s.blocked && (s.owing.length > 0 || sites.length > 0) && (
                <p className="text-muted text-xs">
                  {!s.owing.length ? <SaidText x={noneOwed} /> : part ? t('quiet.ifNowPart', { n: s.owing.length }) : t('quiet.ifNow', { n: s.owing.length, when })}
                </p>
              )}
              <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-50" disabled={busy || !!s.blocked} onClick={() => post('start', t('quiet.confirm'))}>
                {t('quiet.start')}
              </button>
            </>
          )}
          {blockedText && <p className="text-xs text-amber-300">{blockedText}</p>}
        </>
      )}
      {s.phase === 'waiting' && chosen && (
        <>
          {/* A short break chosen: it does not wait for the private sites; its time is kept in a moment, once the list is read. */}
          {brk?.head && (
            <p className="text-amber-300">
              <SaidText x={brk.head} />
            </p>
          )}
          {s.blocked && <p className="text-amber-300">{s.blocked === 'engines_not_ready' ? t('quiet.waitEngines') : s.blocked === 'organize_running' ? t('quiet.waitOrganize') : t('quiet.waitMove')}</p>}
          <button className="text-muted text-xs underline disabled:opacity-50" disabled={busy} onClick={() => post('resume')}>
            {t('quiet.cancel')}
          </button>
        </>
      )}
      {s.phase === 'waiting' && !chosen && (
        <>
          {/* In the minute before the seeding guard's first round, what the private sites are still owed is being checked: not "stopping" yet. */}
          {(s.owing.length > 0 || !s.blocked) && !(checkingFiles && !s.owing.length) && (
            <p className="text-amber-300">{s.guardFirst ? t('quiet.waitGuard') : !s.owing.length ? <SaidText x={noneOwed} /> : part ? t('quiet.waitingPart', { n: s.owing.length }) : t('quiet.waiting', { n: s.owing.length, when })}</p>
          )}
          {s.blocked && <p className="text-amber-300">{s.blocked === 'engines_not_ready' ? t('quiet.waitEngines') : s.blocked === 'organize_running' ? t('quiet.waitOrganize') : t('quiet.waitMove')}</p>}
          {s.owing.length > 0 && (
            <ul className="text-muted space-y-0.5 text-xs">
              {s.owing.slice(0, 5).map((o) => (
                <li key={o.name} className="flex gap-2">
                  {/* One line cut at its end, a tap shows it whole (broken mid-word over lines it was hard to read). */}
                  <ReleaseName name={o.name} className="flex-1" />
                  <span className="shrink-0">{o.untilRatio ? t('quiet.untilRatio') : span(o.minutesLeft)}</span>
                </li>
              ))}
              {s.owing.length > 5 && <li>{t('quiet.more', { n: s.owing.length - 5 })}</li>}
            </ul>
          )}
          {part && <p className="text-muted text-xs">{t('quiet.partNote')}</p>}
          {/* A private site's torrent being checked holds the wait: which one (also with nothing else owed). */}
          {checkingFiles && (
            <p className="text-xs text-amber-300">
              <SaidText x={checkingFiles} />
            </p>
          )}
          {offer && (
            <div className="space-y-1">
              <button className="text-xs underline disabled:opacity-50" disabled={busy || !('by' in offer)} onClick={() => 'by' in offer && askShort(offer.by)}>
                {t('quiet.short.instead')}
              </button>
              <p className={`text-xs ${'off' in offer ? 'text-amber-300' : 'text-muted'}`}>
                <SaidText x={'off' in offer ? offer.off : offer.line} />
              </p>
            </div>
          )}
          <button className="text-muted text-xs underline disabled:opacity-50" disabled={busy} onClick={() => post('resume')}>
            {t('quiet.cancel')}
          </button>
        </>
      )}
      {s.phase === 'stopping' && (
        <>
          {brk?.head ? (
            <p className="text-amber-300">
              ⏳ <SaidText x={brk.head} />
            </p>
          ) : (
            <p className="text-amber-300">⏳ {t('quiet.stoppingNow')}</p>
          )}
          {timeLine}
          {s.error && (
            <>
              <p className="text-xs text-red-400">{t('quiet.stopError')}</p>
              <p className="text-muted text-xs break-words" dir="ltr">
                {s.error}
              </p>
            </>
          )}
          {!s.working && (
            <button className="text-muted text-xs underline disabled:opacity-50" disabled={busy} onClick={() => post('resume')}>
              {t('quiet.cancelStop')}
            </button>
          )}
        </>
      )}
      {s.phase === 'stopped' && (
        <>
          {s.notEjected?.length ? (
            <>
              <p className="text-amber-300">{t('quiet.stoppedPartly')}</p>
              <p className="text-xs text-amber-300">{t('quiet.notEjected', { disks: diskNames(s.notEjected) })}</p>
            </>
          ) : !s.ejected?.length ? (
            <p className="text-amber-300">{t('quiet.stoppedNone')}</p>
          ) : brk?.late ? null : (
            // Past a short break's time the green "can unplug" goes: only the red line, what to do now.
            <p className="text-green-400">✓ {t(others.length ? 'quiet.stoppedLibrary' : 'quiet.stopped')}</p>
          )}
          {others.length > 0 && <p className="text-muted text-xs">{t('quiet.connected', { disks: diskNames(others) })}</p>}
          {timeLine}
          <p className="text-muted text-xs">{t('quiet.afterHelp')}</p>
          <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => post('resume')}>
            {t('quiet.resume')}
          </button>
        </>
      )}
      {s.phase === 'starting' && (
        <>
          {/* A turned-back short break being cancelled: its own line above says nothing was stopped, once. */}
          {cancellingLine(s, now) && <p className="text-amber-300">⏳ {t(s.cancelled ? 'quiet.cancelling' : 'quiet.starting')}</p>}
          {timeLine}
          {s.blocked === 'disk_disconnected' || s.blocked === 'engines_error' ? (
            <p className="text-xs text-amber-300">{t(s.blocked === 'disk_disconnected' ? 'quiet.blockedDisk' : 'quiet.enginesError')}</p>
          ) : (
            cancellingLine(s, now) && <p className="text-muted text-xs">{t(s.cancelled ? 'quiet.cancellingHelp' : 'quiet.startingHelp')}</p>
          )}
        </>
      )}
      {err && (
        <p className="text-xs text-red-400">
          {err.text}
          <RawWords text={err.detail} />
        </p>
      )}
    </div>
  );
}
