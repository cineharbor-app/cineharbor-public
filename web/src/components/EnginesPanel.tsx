import { Fragment, useEffect, useState } from 'react';
import StaleNote from './StaleNote.tsx';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { adoptQuestion, adoptWords, enginesErrorWords, heldKey, isolate, otherDiskCard, postAnswer } from '../diskguards.ts';

/** The subtitles engine: Core stops it on purpose for the whole library copy (days), see core/src/system/movecap.ts. */
const SUBTITLES = 'bazarr';

const BUSY = ['installing_docker', 'waiting_for_host', 'starting_docker', 'pulling', 'starting', 'configuring'];

/** Why the engines stay stopped on purpose, by hold ("disk_disconnected:<slug>" → "disk_disconnected"). */
const heldWhy = (holds: string[]) => [...new Set(holds.map((h) => h.split(':')[0]))];

/**
 * Shows engine install/start progress. Used by the setup wizard and the settings page. `onReady` also says
 * whether the engines are stopped on purpose (held): then nothing here starts them, only the card that holds them.
 */
export default function EnginesPanel({ autoStart = false, onReady }: { autoStart?: boolean; onReady?: (ready: boolean, held: boolean) => void }) {
  const { t } = useTranslation();
  const [started, setStarted] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const { data: s, error, reload, late } = usePoll(api.stackStatus, 2000);
  // While the library is copied the subtitles engine is stopped on purpose: that is no alarm. (No answer: as before.)
  const { data: move } = usePoll(api.libraryMovePhase, 15_000);
  // Reported from an effect, not from the request: an answer that arrives after this panel is gone (the
  // wizard moved on) must not close the next step's gate.
  useEffect(() => {
    if (s) onReady?.(s.phase === 'ready', !!s.holds?.length);
  }, [s]);

  // `button`: the owner tapped; the setup's own first start does not count as his "start the engines again".
  const start = async (button: boolean) => {
    setStarted(true);
    await api.applyStack(undefined, button);
    reload();
  };

  const held = heldWhy(s?.holds ?? []);
  useEffect(() => {
    if (autoStart && !started && s?.phase === 'idle' && !held.length) void start(false);
  }, [autoStart, started, s?.phase, held.length]);

  // Nothing to show yet: home does not answer; or the engines' host does not (Core's plain 503); or, after eight
  // seconds without any answer, that it is taking long. Never "Loading…" for ever.
  if (!s)
    return (
      <p className="text-muted">
        {error && isNoAnswer(error) ? t('offline.card') : error instanceof ApiError && error.code === 'engines_unavailable' ? t('setup.engines.hostSilent') : late ? t('common.slow') : t('common.loading')}
      </p>
    );

  const busy = BUSY.includes(s.phase);
  // "All engines are running" only when the list below says so too: the phase alone stays "ready" while
  // one engine has stopped or is still starting. Same three states as the list.
  const ok = (c: (typeof s.containers)[number]) => c.state === 'running' && (c.health === '' || c.health === 'healthy');
  const paused = (c: (typeof s.containers)[number]) => move?.phase === 'copying' && c.service === SUBTITLES && c.state !== 'running';
  const stopped = s.containers.filter((c) => c.state !== 'running').map((c) => c.service);
  const starting = s.containers.filter((c) => c.state === 'running' && !ok(c)).map((c) => c.service);
  const subsPaused = s.containers.some(paused);
  // Only the subtitles are stopped, and on purpose: the card stays calm and says why in one line.
  const pausedOnly = s.phase === 'ready' && subsPaused && stopped.length === 1 && starting.length === 0;
  const partly = s.phase === 'ready' && !pausedOnly && (stopped.length > 0 || starting.length > 0);
  // Each engine by what it does ("Subtitles"), its own name small after it: the owner does not know them as
  // "bazarr". An engine with no words of its own shows its name alone.
  // A plain function, not a component: one declared in here would be a new type on every poll (every 2 s),
  // and every name would be taken down and drawn again each time.
  const name = (sv: string) => {
    const role = t(`settings.engineRole.${sv}`, { defaultValue: '' });
    return role ? (
      <>
        {role} <bdi dir="ltr" className="text-muted text-xs font-normal">{sv}</bdi>
      </>
    ) : (
      <bdi dir="ltr">{sv}</bdi>
    );
  };
  // The subtitles one is said to be paused on purpose, right next to its name.
  const names = (list: string[]) =>
    list.map((sv, i) => (
      <Fragment key={sv}>
        {i > 0 && ', '}
        {name(sv)}
        {sv === SUBTITLES && subsPaused && <span className="text-muted text-sm font-normal"> {t('settings.pausedForCopy')}</span>}
      </Fragment>
    ));
  // "library_disk_changed: <name>" → its words with the disk's name; an error with no words of its own as it came.
  // While the library disk itself is connected under another name: where, and what brings it back, in their place.
  const errorText = enginesErrorWords(s).map((w) => t(w.key, w.vars)).join('') || null;
  // The disk in the library's place, where the library disk is (or may be), and what the card offers: no switch while
  // the look at the other disks failed as a whole, or a disk that may be the library disk has no id from the Mac.
  const other = otherDiskCard(s);

  return (
    <div className="space-y-4">
      {/* The engines' host did not answer just now: what follows is what was last seen. */}
      {s.hostSilent && <p className="text-muted text-sm" data-not-known="host">{t('setup.engines.hostSilent')}</p>}
      {/* The host answered and only its list of the engines did not come back: what follows is as last seen, or nothing yet. */}
      {s.listNotKnown && <p className="text-muted text-sm" data-not-known="list">{t(s.seenAt ? 'setup.engines.listSeen' : 'setup.engines.listNotKnown')}</p>}
      <div className="bg-panel border-line flex items-center gap-3 rounded-xl border p-4">
        {busy ? (
          <span className="border-accent h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" />
        ) : partly ? (
          <span className="text-amber-300">!</span>
        ) : s.phase === 'ready' ? (
          <span className="text-green-400">✓</span>
        ) : s.phase === 'error' ? (
          <span className="text-red-400">✕</span>
        ) : null}
        <div className="min-w-0 flex-1">
          {/* Held and stopped: "ready to install" would be wrong, the box below says why they wait. */}
          {partly ? (
            <div className="font-medium text-amber-300">
              {stopped.length > 0 && (
                <p>
                  {t('settings.someStopped')} {names(stopped)}
                </p>
              )}
              {starting.length > 0 && (
                <p>
                  {t('settings.someStarting')} {names(starting)}
                </p>
              )}
            </div>
          ) : pausedOnly ? (
            <>
              <div className="font-medium">{t('settings.enginesRunning')}</div>
              <div className="text-muted text-sm">{t('settings.subsPausedForCopy')}</div>
            </>
          ) : (
            <div className="font-medium">{held.length && s.phase === 'idle' ? t('setup.engines.held.stopped') : t(`setup.engines.phases.${s.phase}`)}</div>
          )}
          {busy && <div className="text-muted text-sm break-words" dir="ltr">{s.message}</div>}
          {/* The containers as seen a moment ago, while Core asks the engines' host again. */}
          <StaleNote of={s} className="block" />
          {errorText && <div className="text-sm text-red-400">{errorText}</div>}
        </div>
        {!busy && s.phase !== 'ready' && !held.length && (
          <button className="bg-accent rounded-lg px-4 py-2 font-medium text-black" onClick={() => void start(true)}>
            {s.phase === 'error' ? t('setup.engines.retry') : t('setup.engines.start')}
          </button>
        )}
      </div>

      {other && <OtherDisk {...other} onDone={reload} />}

      {held.length > 0 && (
        <div className="space-y-1 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          <p className="font-medium">{t('setup.engines.held.intro')}</p>
          {held.map((h) => (
            <p key={h}>{t(heldKey(h))}</p>
          ))}
        </div>
      )}

      {s.containers.length > 0 && (
        <ul className="grid gap-2 sm:grid-cols-2">
          {s.containers.map((c) => {
            const good = ok(c);
            const off = paused(c);
            return (
              <li key={c.service} className="bg-panel border-line flex items-center justify-between rounded-lg border px-3 py-2 text-sm">
                <span>{name(c.service)}</span>
                <span className={good ? 'text-green-400' : c.state === 'running' ? 'text-accent' : off ? 'text-muted' : 'text-red-400'}>
                  {good ? t('settings.healthy') : c.state === 'running' ? t('settings.starting') : off ? t('settings.pausedShort') : t('settings.notRunning')}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {s.log.length > 0 && (
        <div>
          <button className="text-muted text-sm underline" onClick={() => setShowLog(!showLog)}>
            {t('setup.engines.showLog')}
          </button>
          {showLog && (
            <pre className="bg-panel border-line mt-2 max-h-60 overflow-auto rounded-lg border p-3 text-xs" dir="ltr">
              {s.log.join('\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Another disk is at the library's place, and the engines' start refuses it (Core's `diskChanged`): what is on it,
 * and the owner's one choice for a library disk replaced on purpose. The question names how much is on the disk;
 * the request sends back the id this card showed, so Core acts only if that very disk is still there.
 */
function OtherDisk({ d, away, maybe, blind, unnoted, offer, onDone }: NonNullable<ReturnType<typeof otherDiskCard>> & { onDone: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; detail?: string } | null>(null);
  // How much is on the disk, set apart in a Hebrew sentence; none when Core could not read it (never "0 GB of 0 GB").
  const q = adoptQuestion(d, unnoted);
  const adopt = async () => {
    // A wrong yes starts the engines on a disk that may not be the library's: the safe answer holds the focus.
    const yes = await askConfirm(t(q.key, q.amounts ?? {}), { danger: true, yes: t('setup.engines.diskChanged.adopt'), no: t('common.cancel') });
    if (!d.uuid || !yes) return;
    setBusy(true);
    setMsg(null);
    const r = await postAnswer('/api/stack/adopt-disk', { root: d.root, uuid: d.uuid });
    const w = r.ok ? null : adoptWords(r.error ?? 'failed');
    setMsg(w ? { ok: false, text: t(w.key, w.vars ?? {}), detail: w.detail } : { ok: true, text: t('setup.engines.diskChanged.adopted') });
    setBusy(false);
    onDone();
  };
  return (
    <div className="space-y-2 rounded-xl border border-red-500/40 bg-red-500/5 p-4 text-sm">
      <p>
        {q.amounts && `${t('setup.engines.diskChanged.onIt', q.amounts)} `}
        {t(d.holdsLibrary ? 'setup.engines.diskChanged.hasLibrary' : 'setup.engines.diskChanged.noLibrary')}
      </p>
      {/* Not offered while the library disk itself is connected under another name: the card above says so. */}
      {offer === 'adopt' && (
        <button className="border-line rounded-lg border px-3 py-1.5 disabled:opacity-50" disabled={busy} onClick={adopt}>
          {t('setup.engines.diskChanged.adopt')}
        </button>
      )}
      {offer === 'noId' && <p className="text-muted text-xs">{t('setup.engines.diskChanged.noId')}</p>}
      {/* Another disk that may be the library disk, its id not said: nothing is switched until that is known. */}
      {offer === 'maybe' && maybe && <p className="text-muted text-xs">{t('setup.engines.diskChanged.err.library_disk_maybe_elsewhere', { mount: isolate(maybe.mount) })}</p>}
      {/* The look at the other disks failed as a whole: nothing is switched until it can be looked at again. */}
      {offer === 'blind' && <p className="text-muted text-xs">{t('setup.engines.diskChanged.err.library_disk_look_failed')}</p>}
      {msg && (
        <p className={`text-xs ${msg.ok ? 'text-green-400' : 'text-red-400'}`}>
          {msg.text}
          {msg.detail && (
            <span className="text-muted block break-words rtl:text-right" dir="ltr">
              {msg.detail}
            </span>
          )}
        </p>
      )}
    </div>
  );
}
