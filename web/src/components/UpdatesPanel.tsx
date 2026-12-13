import { useEffect, useState } from 'react';
import type { UpdateStatus } from '../api.ts';
import { isolateLatin } from '../i18n/index.ts';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { backOnVersion, installWaitsForViewing, restartWaits, updateBusy, versionToAwait } from '../updates.ts';

export default function UpdatesPanel() {
  const { t, i18n } = useTranslation();
  const { data: s, reload, apply } = usePoll(api.updateStatus, 5000);
  const [checking, setChecking] = useState(false);
  // The phone's request itself got no answer from home (away, the Mac restarting): said apart, since then
  // nothing is known about the Mac's own check. Or Install found nothing newer to install.
  const [note, setNote] = useState<'noAnswer' | 'noUpdate' | null>(null);
  // Home answered a status poll: the "no answer" note is no longer true (it used to stay until the next tap).
  useEffect(() => setNote((n) => (n === 'noAnswer' ? null : n)), [s]);
  // The "before everyone else" box while its save is on its way (Core checks the new channel before it
  // answers, up to about 20 s): the box shows the choice at once, then what Core says.
  const [early, setEarly] = useState<boolean | null>(null);
  // Right after unticking, when the stable check found nothing newer: the installed test version stays.
  const [earlyOff, setEarlyOff] = useState(false);
  if (!s) return null;

  const failed = (e: unknown) => setNote(isNoAnswer(e) ? 'noAnswer' : e instanceof ApiError && e.code === 'no_update' ? 'noUpdate' : null);
  const setNoAnswer = (on: boolean) => setNote(on ? 'noAnswer' : null);
  const check = async () => {
    setChecking(true);
    setNoAnswer(false);
    await api.checkUpdate().catch(failed).finally(() => setChecking(false));
    reload();
  };
  const busy = ['downloading', 'installing', 'restarting'].includes(s.state);
  // The version on offer is the one that just failed to start and was rolled back: never offer it again
  // (the banner hides it too); a newer, fixed version is offered as usual.
  const failedAgain = s.available && s.latest === s.rolledBack;
  const offer = s.available && !failedAgain;
  // Only "busy" (a library switch, Organize) has a sentence of its own. Anything else Core reports is the raw
  // message of a check or a download that could not reach the update site ("fetch failed"), and it comes with or
  // without a version on offer: Core keeps the last version it saw when a check fails. So it always gets the
  // plain line, the raw text stays under it for a report, and "Up to date" would be a guess.
  const busyReason = updateBusy(s.error);
  const setChannel = (on: boolean) => {
    const before = s.lastCheck;
    setNoAnswer(false);
    setEarly(on);
    setEarlyOff(false);
    api.setUpdateChannel(on ? 'beta' : 'stable').then(
      (r) => {
        // The save's answer is Core's status after the switch: shown as it is, so a poll sent before it
        // (still with the old choice) cannot tick the box back for a moment.
        apply(r);
        setEarly(null);
        // Only a check made after the switch tells what the stable side offers; one that failed or did not
        // finish in time tells nothing, and then nothing more is said.
        setEarlyOff(!on && r.channel === 'stable' && !!r.lastCheck && r.lastCheck !== before && !r.error && !r.available);
      },
      // No answer or a refusal: the box goes back to what Core last said, and the next poll tells.
      (e) => (failed(e), setEarly(null), reload()),
    );
  };
  const notReached = !!s.error && !busyReason;
  // The box's save waits for Core's check of the new side (up to about 20 s): the card says it is checking,
  // and a second check cannot be started meanwhile.
  const checkingNow = checking || early !== null;
  const waits = restartWaits(s);
  // "Install now", and "Restart now" on a restart that waits for a viewing: the same tap to Core.
  const install = () => {
    setNoAnswer(false);
    api.installUpdate().then((r) => {
      reload();
      // The version Core is installing, which may not be the one this page last saw on offer.
      const next = versionToAwait(r, s);
      const wait = setInterval(() => api.version().then((v) => backOnVersion(v.version, next) && (clearInterval(wait), location.reload())).catch(() => {}), 3000);
    }, (e) => (failed(e), reload()));
  };

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {t('updates.current')}: <bdi dir="ltr" className="font-medium">{s.current}</bdi>
        </span>
        {failedAgain ? null : offer ? (
          <span className="text-accent">
            {t('updates.available', { v: s.latest })}
          </span>
        ) : s.latest && !notReached && s.state !== 'error' ? (
          <span className="text-green-400">✓ {t('updates.upToDate')}</span>
        ) : null}
      </div>
      {!s.enabled && <p className="text-muted">{t('updates.notConfigured')}</p>}
      {offer && <Changes title={t('updates.whatsNew', { v: s.latest })} items={lang(s.changes)} fallback={s.notes} />}
      {waits ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-accent">{t(`updates.restartWaits.${waits}`)}</p>
          {waits === 'viewing' && (
            <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black" onClick={install}>
              {t('updates.restartNow')}
            </button>
          )}
        </div>
      ) : (
        busy && <p className="text-accent">{t(`updates.state.${s.state}`)}</p>
      )}
      {note === 'noAnswer' && <p className="text-amber-300">{t('updates.noAnswer')}</p>}
      {note === 'noUpdate' && !notReached && <p className="text-muted">{t('updates.noUpdate')}</p>}
      {notReached ? (
        <div>
          <p className="text-amber-300">{t('updates.notReached')}</p>
          <p dir="ltr" className="text-muted text-xs break-words">{s.error}</p>
        </div>
      ) : (
        // A restart that waits already says what it waits for; a refused "Restart now" needs no second sentence.
        busyReason && !waits && <p className="text-red-400">{t(`updates.busy.${busyReason}`)}</p>
      )}
      {s.rolledBack && <p className="text-amber-300">{t(failedAgain ? 'updates.rolledBackWait' : 'updates.rolledBack', { v: s.rolledBack })}</p>}
      {s.enabled && (
        <div className="flex flex-wrap items-center gap-2">
          {/* A restart that waits has its own "Restart now" above: one button for the one tap. */}
          {offer && !waits && (
            <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={install}>
              {t('updates.install')}
            </button>
          )}
          <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-50" disabled={checkingNow || busy} onClick={check}>
            {checkingNow ? t('updates.checking') : t('updates.check')}
          </button>
        </div>
      )}
      {/* Right under "Install now": the version on offer installs by itself once the viewing is over. */}
      {installWaitsForViewing(s) && offer && <p className="text-muted">{t('updates.waitViewing')}</p>}
      {s.enabled && (
        <div className="space-y-2">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={s.autoUpdate} onChange={(e) => (setNoAnswer(false), api.setAutoUpdate(e.target.checked).then(reload, failed))} />
            {t('updates.auto')}
          </label>
          {/* Not while a version downloads or installs: it came from the side being left, and Core refuses. */}
          <div>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={early ?? s.channel === 'beta'} disabled={busy || early !== null} onChange={(e) => setChannel(e.target.checked)} />
              {t('updates.early')}
            </label>
            {/* Outside the label: a tap on the explanation does not change the choice. */}
            <p className="text-muted ps-6 text-xs">{t('updates.earlyHelp')}</p>
          </div>
          {earlyOff && s.channel === 'stable' && !s.available && <p className="text-accent">{t('updates.earlyOff')}</p>}
        </div>
      )}
      {s.lastCheck && <p className="text-muted text-xs">{t('updates.lastCheck', { when: new Date(s.lastCheck).toLocaleString(i18n.language) })}</p>}
      <OwnInstaller />
      <History current={s.current} />
    </div>
  );

  function lang(c: UpdateStatus['changes']) {
    return c ? (i18n.language === 'he' ? c.he : c.en) : [];
  }
}

function Changes({ title, items, fallback }: { title: string; items: string[]; fallback?: string | null }) {
  if (!items.length && !fallback) return null;
  return (
    <div className="border-accent/40 bg-accent/5 rounded-lg border p-3">
      <div className="text-accent mb-1 font-medium">{title}</div>
      {items.length ? (
        <ul className="list-disc space-y-0.5 ps-5">
          {items.map((x, i) => (
            <li key={i}>{isolateLatin(x)}</li>
          ))}
        </ul>
      ) : (
        <p dir="auto">{fallback}</p>
      )}
    </div>
  );
}

/** Full version history, collapsed by default. */
function History({ current }: { current: string }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const { data } = usePoll(api.changelog);
  if (!data?.length) return null;
  return (
    <div>
      <button className="text-muted text-xs underline" onClick={() => setOpen(!open)}>
        {open ? t('updates.hideHistory') : t('updates.history')}
      </button>
      {open && (
        <ol className="mt-3 space-y-3">
          {data.map((e) => (
            <li key={e.version}>
              <div className="flex items-center gap-2">
                <bdi dir="ltr" className="font-medium">{e.version}</bdi>
                <span className="text-muted text-xs">{new Date(e.date).toLocaleDateString(i18n.language)}</span>
                {e.version === current && <span className="rounded bg-green-500/15 px-1.5 text-xs text-green-300">{t('updates.installed')}</span>}
              </div>
              <ul className="text-muted list-disc space-y-0.5 ps-5 text-xs">
                {(i18n.language === 'he' ? e.he : e.en).map((x, i) => (
                  <li key={i}>{isolateLatin(x)}</li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * The owner's own install command, for a new Mac or a fresh install (GET /api/update/own-installer): only a build with its
 * own place on the update server has one. Asked once; nothing shown when there is none or no answer.
 */
function OwnInstaller() {
  const { t } = useTranslation();
  const [command, setCommand] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    fetch('/api/update/own-installer')
      .then((r) => (r.ok ? (r.json() as Promise<{ command?: unknown }>) : null))
      .then((j) => setCommand(typeof j?.command === 'string' ? j.command : null))
      .catch(() => setCommand(null));
  }, []);
  if (!command) return null;
  const copy = navigator.clipboard?.writeText ? () => navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false)) : undefined;
  return (
    <div className="border-line space-y-1 rounded-lg border p-2" data-own-installer>
      <p className="font-medium">{t('updates.ownInstaller.title')}</p>
      <p className="text-muted text-xs">{t('updates.ownInstaller.help')}</p>
      <code dir="ltr" className="block overflow-x-auto rounded bg-black/30 p-2 text-xs break-all select-all">
        {command}
      </code>
      {copy && (
        <button type="button" className="border-line rounded-lg border px-3 py-1 text-xs" onClick={() => void copy()}>
          {copied ? t('updates.ownInstaller.copied') : t('updates.ownInstaller.copy')}
        </button>
      )}
    </div>
  );
}
