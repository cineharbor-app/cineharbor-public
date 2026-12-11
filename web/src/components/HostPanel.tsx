import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer, type HostId } from '../api.ts';
import { usePoll } from '../hooks.ts';
import HostMoveTap from './HostMoveTap.tsx';

// Program names are English inside the Hebrew sentences: isolated, or the punctuation around them jumps.
const iso = (s: string) => `⁨${s}⁩`;
const STEPS = ['stopping', 'quitting', 'starting', 'up'] as const;
const DAY = 24 * 3_600_000;
const NAMES: Record<HostId, string> = { orbstack: 'OrbStack', 'docker-desktop': 'Docker Desktop' };

/**
 * Settings → "The engines' host": which program runs the download engines (Docker Desktop). On a Mac whose engines
 * still run in the program CineHarbor no longer supports (10 December 2026), where their move stands and what its
 * owner must do: install Docker Desktop, or open it once. The move itself is Core's (core/src/stack/hostswitch.ts): no
 * tap switches the program.
 */
export default function HostPanel() {
  const { t, i18n } = useTranslation();
  // Every 3 s while a move or an install is on its way, else every 30 s.
  const [fast, setFast] = useState(false);
  const { data: h, reload } = usePoll(
    () =>
      api.engineHost().then((d) => {
        setFast((!!d.switch && d.switch.phase !== 'done') || d.install?.phase === 'downloading' || d.install?.phase === 'waiting_for_drag');
        return d;
      }),
    fast ? 3_000 : 30_000,
    [fast],
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(false);
  // Core's own words for each step (English, for a report): shown on a tap.
  const [steps, setSteps] = useState(false);
  if (!h) return null;
  const name = (id: HostId) => iso(h.hosts.find((x) => x.id === id)?.name ?? NAMES[id]);
  const sw = h.switch;
  const on = !!sw && sw.phase !== 'done';
  const time = (ms: number) => new Date(ms).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
  const leave = h.leaving;
  const to: HostId = 'docker-desktop';
  const from: HostId = 'orbstack';
  const names = { from: name(from), to: name(to) };
  const retrying = !!sw?.retry && !sw.retry.recoveredAt;
  // The program the engines left is named only while they still run there, or while a move is being finished.
  const stillThere = h.chosen === 'orbstack' || on || retrying;

  const doInstall = async () => {
    setBusy(true);
    setErr(false);
    try {
      await api.installHost();
      setFast(true);
    } catch (e) {
      setErr(isNoAnswer(e) || e instanceof ApiError);
    } finally {
      setBusy(false);
      reload();
    }
  };
  const install = h.install?.host === to ? h.install : null;
  // States in which only that Mac's owner can help (core/src/system/health.ts `leaveItem` says them on Home too).
  const owners = !!leave && ['approve', 'stopped', 'held', 'terms'].includes(leave.state);
  const waitWhy = leave?.state === 'waiting' && leave.why && !['later', 'not_open'].includes(leave.why) ? leave.why : null;

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('engineHost.help')}</p>
      {/* Not while it moves (the steps below say where they are), nor while a failed move left them held. */}
      {!on && !retrying && <p className="font-medium">{t('engineHost.runs', { name: name(h.chosen) })}</p>}
      <ul className="text-muted space-y-0.5 text-xs">
        {h.hosts.map((x) => (
          <li key={x.id}>
            {t('engineHost.hostLine', {
              name: iso(x.name),
              state: [x.installed ? t('engineHost.installed') : t('engineHost.notInstalled'), x.installed && x.running !== null ? (x.running ? t('engineHost.open') : t('engineHost.closed')) : null].filter(Boolean).join(' · '),
            })}
          </li>
        ))}
      </ul>

      {/* A Mac still on the program that is no longer supported: the move, and what its owner must do for it. */}
      {leave && leave.state !== 'moving' && (
        <div className={`space-y-2 rounded-lg border p-3 ${leave.state === 'install' || leave.why === 'not_open' || leave.why === 'later' || owners ? 'border-amber-400/50' : 'border-sky-700/50'}`}>
          {/* Not once the engines left it (a move that is being finished, or that waits for the new program's terms). */}
          {leave.state !== 'held' && leave.state !== 'terms' && <p className="font-medium">{t('engineHost.leave.title', names)}</p>}
          {leave.state === 'install' &&
            (install && install.phase !== 'failed' ? (
              <p>{t(`engineHost.installing.${install.phase}`, { name: names.to })}</p>
            ) : (
              <>
                <p className="text-amber-300">{t('engineHost.leave.install', names)}</p>
                <p className="text-muted text-xs">{t('engineHost.installHelp')}</p>
                <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-60" disabled={busy} onClick={() => void doInstall()}>
                  {t('engineHost.install', { name: names.to })}
                </button>
                {install?.phase === 'failed' && <p className="text-amber-300">{t('engineHost.installing.failed', { name: names.to })}</p>}
                {err && <p className="text-amber-300">{t('engineHost.failed')}</p>}
              </>
            ))}
          {leave.state === 'waiting' && leave.why === 'not_open' && <p className="text-amber-300">{t('engineHost.leave.open', names)}</p>}
          {leave.state === 'waiting' && leave.why === 'later' && <p className="text-amber-300">{t('engineHost.leave.later', { ...names, time: time(leave.nextAt ?? Date.now()) })}</p>}
          {waitWhy && <p>{t(`engineHost.leave.wait.${waitWhy}`, { defaultValue: t('engineHost.leave.wait.other') })}</p>}
          {leave.state === 'due' && <p>{t('engineHost.leave.due')}</p>}
          {/* Only that Mac's owner can help: the same words as Home's, with the one tap where there is one. */}
          {owners && <p className="text-amber-300">{t(`health.hostMove.${leave.state}`, names)}</p>}
          {(leave.state === 'approve' || leave.state === 'stopped') && <HostMoveTap state={leave.state} to={names.to} done={reload} />}
          {leave.state !== 'held' && leave.state !== 'terms' && <p className="text-muted text-xs">{t('engineHost.leave.note', names)}</p>}
        </div>
      )}

      {on && sw && (
        <div className="space-y-1 rounded-lg border border-sky-700/50 p-3">
          <p>{t('engineHost.switching', { from: name(sw.from), to: name(sw.to), min: Math.max(0, Math.round((Date.now() - sw.at) / 60_000)) })}</p>
          {sw.phase === 'rolling_back' ? (
            <p className="text-amber-300">{t('engineHost.rollingBack', { from: name(sw.from) })}</p>
          ) : (
            <ol className="space-y-0.5">
              {STEPS.map((step, i) => {
                const at = STEPS.indexOf(sw.phase as (typeof STEPS)[number]);
                const mark = i < at ? '✓' : i === at ? '…' : '·';
                return (
                  <li key={step} className={i === at ? 'font-medium' : i < at ? 'text-muted' : 'text-muted opacity-70'}>
                    <span aria-hidden className="inline-block w-4">{mark}</span> {t(`engineHost.step.${step}`, { from: name(sw.from), to: name(sw.to) })}
                  </li>
                );
              })}
            </ol>
          )}
          <p className="text-muted text-xs">{t('engineHost.leave.note', { to: name(sw.to) })}</p>
        </div>
      )}

      {/* The last move's outcome, for a day: once it worked, the program it left is not named. */}
      {!on && sw?.outcome && sw.endedAt && Date.now() - sw.endedAt < DAY && (sw.outcome === 'switched' || stillThere) && (
        <div className={sw.outcome === 'switched' ? '' : 'text-amber-300'}>
          <p>{t(`engineHost.outcome.${sw.outcome}`, { from: name(sw.from), to: name(sw.to), time: time(sw.at) })}</p>
          {sw.outcome !== 'switched' && sw.why && (
            <p className="text-muted text-xs break-words">
              {t('engineHost.why')} <bdi dir="ltr">{sw.why}</bdi>
            </p>
          )}
        </div>
      )}
      {/* A move that left the engines held: Core keeps trying (said until it worked). */}
      {retrying && sw?.retry && <p className="text-amber-300">{t('engineHost.retrying', { from: name(sw.from), to: name(sw.to), n: sw.retry.tries + 1, time: time(sw.retry.nextAt) })}</p>}
      {stillThere && sw?.steps.length ? (
        <div className="text-muted text-xs">
          <button className="underline" onClick={() => setSteps((x) => !x)}>
            {t('engineHost.stepsShow')}
          </button>
          {steps && (
            <ul dir="ltr" className="mt-1 space-y-0.5 break-words">
              {sw.steps.slice(-20).map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {h.other?.ours?.length ? <p className="text-amber-300">{t('engineHost.otherFound', { name: name(h.other.host) })}</p> : null}
    </div>
  );
}
