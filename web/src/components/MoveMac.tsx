import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { askConfirm, ConfirmHost } from './ConfirmDialog.tsx';
import { MiniMarkdown } from '../minimarkdown.tsx';
import { sites } from '../sites/index.ts';

/**
 * "Move to a new Mac" (core/src/system/movemac.ts and movechecks.ts): the Settings card that prepares the old Mac and
 * shows the checks after the move, Home's card while those checks run, and the page a handed-over Mac shows.
 */

type Phase = 'idle' | 'waiting' | 'pausing' | 'backup' | 'stopping' | 'plex' | 'ready' | 'failed' | 'undoing';
export type CheckRow = { id: string; status: 'passed' | 'not_yet' | 'failed'; code: string; n?: Record<string, number | string>; names?: string[] };
export type AfterView = { phase: 'checking' | 'done' | 'hidden'; openAtEnd?: string[] | null; arrivedAt: number; preparedAt: number | null; pauseResumed: number | null; doneAt: number | null; checks: CheckRow[]; canHide: boolean };
export type MoveStatus = {
  prepare: { phase: Phase; pauseLeft?: boolean; error?: string; errorSince?: number; failed?: { code: string; from: Phase; detail?: string }; handedOver?: { at: number }; backupDir?: string; working?: Phase | null };
  blocked: string | null;
  after: AfterView | null;
  handedOver: { at: number | null; idKnown: boolean; backupDir: string | null } | null;
};

const STEPS: Phase[] = ['waiting', 'pausing', 'backup', 'stopping', 'plex', 'ready'];
const read = () => fetch('/api/move-mac').then((r) => (r.ok ? (r.json() as Promise<MoveStatus>) : Promise.reject(new Error(String(r.status)))));

/** A tap on one of the card's buttons: the refusal or the silence said in plain words. */
async function post(url: string): Promise<string | null> {
  const r = await fetch(url, { method: 'POST' }).catch(() => null);
  if (!r) return 'noAnswer';
  if (r.ok) return null;
  const b = (await r.json().catch(() => null)) as { error?: string } | null;
  return b?.error ?? 'noAnswer';
}

function useWhen() {
  const { i18n } = useTranslation();
  return (t: number | null | undefined) => (t ? new Date(t).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }) : '');
}

/** The guide (docs/MOVE-MAC-HE.md), shown inside the app: it is read from the build, so it works away from GitHub too. */
export function GuideButton() {
  const { t } = useTranslation();
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const open = () =>
    import('../moveguide.ts')
      .then((m) => (setFailed(false), setText(m.default)))
      .catch(() => setFailed(true));
  return (
    <div>
      <button className="text-accent text-sm underline" onClick={open}>
        {t('newMac.guide')}
      </button>
      {failed && <p className="text-xs text-amber-300">{t('newMac.guideFailed')}</p>}
      {text !== null && (
        <div className="bg-bg fixed inset-0 z-50 overflow-y-auto" role="dialog" aria-modal="true" data-move-guide>
          <div className="mx-auto max-w-2xl px-4 py-6" dir="rtl" lang="he">
            <button className="border-line mb-4 rounded-lg border px-4 py-1.5 text-sm" onClick={() => setText(null)}>
              {t('newMac.guideClose')}
            </button>
            <MiniMarkdown text={text} />
            <button className="border-line mt-6 rounded-lg border px-4 py-1.5 text-sm" onClick={() => setText(null)}>
              {t('newMac.guideClose')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const tone = { passed: 'text-emerald-300', not_yet: 'text-amber-300', failed: 'text-red-300' } as const;
const mark = { passed: '✓', not_yet: '…', failed: '✕' } as const;

/** One check: its name, passed / not yet / failed, and what it found or what to do. */
function CheckLine({ c, compact }: { c: CheckRow; compact?: boolean }) {
  const { t } = useTranslation();
  const generic = c.code === 'not_run' || c.code === 'not_known' ? t(`newMac.check.generic.${c.code}`) : '';
  const words = t(`newMac.check.${c.id}.${c.code}`, { ...(c.n ?? {}), defaultValue: generic || t('newMac.check.generic.not_known') });
  return (
    <li className="flex gap-2" data-check={c.id} data-status={c.status}>
      <span className={`${tone[c.status]} w-4 shrink-0 text-center`} aria-hidden>
        {mark[c.status]}
      </span>
      <div className="min-w-0">
        <p>
          <span className="font-medium">{t(`newMac.check.${c.id}.title`)}</span> · <span className={tone[c.status]}>{t(`newMac.status.${c.status}`)}</span>
        </p>
        {!(compact && c.status === 'passed') && <p className="text-muted text-xs break-words">{words}</p>}
        {c.names && c.names.length > 0 && c.status !== 'passed' && (
          <p className="text-xs break-words">
            {c.names.map((n, i) => (
              <span key={i}>
                {i > 0 && ', '}
                <bdi>{n}</bdi>
              </span>
            ))}
          </p>
        )}
      </div>
    </li>
  );
}

/** The checks after the move, with Check again and (once disks and torrents passed) Hide. */
function AfterChecks({ after, reload, compact }: { after: AfterView; reload: () => void; compact?: boolean }) {
  const { t } = useTranslation();
  const when = useWhen();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const act = async (url: string) => {
    setBusy(true);
    const e = await post(url);
    setBusy(false);
    setSaid(e ? (e === 'noAnswer' ? t('newMac.noAnswer') : t('newMac.actionFailed', { what: e })) : null);
    reload();
  };
  const shown = compact ? after.checks.filter((c) => c.status !== 'passed') : after.checks;
  return (
    <div className="space-y-2">
      {!compact && <p className="text-muted">{t('newMac.afterHelp')}</p>}
      {!compact && after.preparedAt && <p className="text-muted text-xs">{t('newMac.afterFrom', { date: when(after.preparedAt) })}</p>}
      {after.pauseResumed && <p className="text-xs text-emerald-300">{t('newMac.afterResumed')}</p>}
      <ul className="space-y-2">
        {shown.map((c) => (
          <CheckLine key={c.id} c={c} compact={compact} />
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={busy} onClick={() => act('/api/move-mac/checks/again')}>
          {t('newMac.again')}
        </button>
        {after.canHide && !compact && (
          <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={busy} onClick={() => act('/api/move-mac/checks/hide')}>
            {t('newMac.hide')}
          </button>
        )}
        {compact && (
          <Link className="text-accent text-sm underline" to="/settings#move-mac">
            {t('newMac.homeLink')}
          </Link>
        )}
      </div>
      {after.canHide && !compact && <p className="text-muted text-xs">{t('newMac.hideNote')}</p>}
      {said && <p className="text-xs text-amber-300">{said}</p>}
    </div>
  );
}

/** The steps of the preparation, the current one marked. */
function Steps({ phase }: { phase: Phase }) {
  const { t } = useTranslation();
  const at = STEPS.indexOf(phase);
  return (
    <ol className="space-y-1">
      {STEPS.map((s, i) => (
        <li key={s} className={`flex gap-2 ${i === at ? 'font-medium' : i < at ? 'text-muted' : 'text-muted/70'}`} data-step={s}>
          <span className="w-4 shrink-0 text-center" aria-hidden>
            {i < at ? '✓' : i === at ? '›' : '·'}
          </span>
          <span>
            {t(`newMac.steps.${s}`)}
            {i === at && phase !== 'ready' && <span className="text-accent"> · {t('newMac.stepNow')}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** What to do now: Migration Assistant, step by step. */
function ReadySteps() {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <p className="font-medium text-emerald-300">{t('newMac.readyTitle')}</p>
      <ol className="list-decimal space-y-1 ps-5">
        {(['s1', 's2', 's3', 's4', 's5'] as const).map((k) => (
          <li key={k}>{t(`newMac.readySteps.${k}`)}</li>
        ))}
      </ol>
    </div>
  );
}

function Card({ children }: { children: ReactNode }) {
  return <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">{children}</div>;
}

/** Settings: "Move to a new Mac". */
export function MoveMacPanel() {
  const { t } = useTranslation();
  const when = useWhen();
  const { data, reload } = usePoll(read, 5_000);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  if (!data) return null;
  const p = data.prepare;
  const busyWords = (code: string) => t(`newMac.busy.${code}`, { defaultValue: code });
  const act = async (url: string, confirm?: string) => {
    if (confirm && !(await askConfirm(confirm))) return;
    setBusy(true);
    const e = await post(url);
    setBusy(false);
    setSaid(e ? (e === 'noAnswer' ? t('newMac.noAnswer') : t('newMac.blocked', { what: busyWords(e) })) : null);
    reload();
  };
  const preparing = ['waiting', 'pausing', 'backup', 'stopping', 'plex'].includes(p.phase);
  return (
    <Card>
      {data.after?.phase === 'checking' && (
        <div className="border-line space-y-2 border-b pb-3" data-after-move>
          <p className="font-medium">{t('newMac.afterTitle')}</p>
          <AfterChecks after={data.after} reload={reload} />
        </div>
      )}
      {data.after && data.after.phase !== 'checking' && !data.after.openAtEnd?.length && <p className="text-xs text-emerald-300">{t(data.after.phase === 'done' ? 'newMac.afterDone' : 'newMac.afterHidden', { date: when(data.after.doneAt) })}</p>}
      {data.after?.openAtEnd?.length ? <p className="text-xs text-amber-300">{t('newMac.afterOpenAtEnd', { what: data.after.openAtEnd.map((id) => t(`newMac.check.${id}.title`)).join(', ') })}</p> : null}
      {p.phase === 'idle' && p.pauseLeft && <p className="text-xs text-amber-300">{t('newMac.pauseLeft')}</p>}
      {p.phase === 'idle' && (
        <>
          <p className="text-muted">{t('newMac.help')}</p>
          <p className="text-muted">{t('newMac.takes')}</p>
          {/* Only a private site's torrents owe seeding: with none installed (the public copy) there is nothing to say. */}
          {sites.length > 0 && <p className="text-muted text-xs">{t('newMac.seeding')}</p>}
          {data.blocked && <p className="text-xs text-amber-300">{t('newMac.blocked', { what: busyWords(data.blocked) })}</p>}
          <button className="bg-accent rounded-lg px-4 py-2 text-black disabled:opacity-50" disabled={busy || !!data.blocked} onClick={() => act('/api/move-mac/start', t('newMac.prepareConfirm'))}>
            {t('newMac.prepare')}
          </button>
        </>
      )}
      {preparing && (
        <>
          <p className="font-medium">{t('newMac.preparing')}</p>
          <Steps phase={p.phase} />
          {p.error && (
            <div className="text-xs text-amber-300">
              <p>{t('newMac.retrying')}</p>
              <p className="break-words" dir="ltr">
                {p.error.slice(0, 200)}
              </p>
            </div>
          )}
          <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={busy} onClick={() => act('/api/move-mac/cancel', t('newMac.cancelConfirm'))}>
            {t('newMac.cancel')}
          </button>
        </>
      )}
      {p.phase === 'failed' && p.failed && (
        <>
          <p className="font-medium text-red-300">{t('newMac.failed', { step: t(`newMac.steps.${p.failed.from}`) })}</p>
          <p>{t(`newMac.failedWhy.${p.failed.code}`, { defaultValue: t('newMac.failedWhy.step_failed') })}</p>
          {p.failed.detail && (
            <p className="text-muted text-xs break-words" dir="ltr">
              {p.failed.detail}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            <button className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-50" disabled={busy} onClick={() => act('/api/move-mac/retry')}>
              {t('newMac.retry')}
            </button>
            <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={busy} onClick={() => act('/api/move-mac/cancel', t('newMac.cancelConfirm'))}>
              {t('newMac.cancel')}
            </button>
          </div>
        </>
      )}
      {p.phase === 'undoing' && <p className="text-amber-300">{t('newMac.undoing')}</p>}
      {p.phase === 'ready' && (
        <>
          <Steps phase="ready" />
          <ReadySteps />
        </>
      )}
      {said && <p className="text-xs text-amber-300">{said}</p>}
      <GuideButton />
    </Card>
  );
}

/** Home: the checks after the move while they run (only what has not passed, and a link to the details). */
export function MoveMacHome() {
  const { t } = useTranslation();
  const { data, reload } = usePoll(read, 30_000);
  if (!data?.after || data.after.phase !== 'checking') return null;
  return (
    <section className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm" data-move-home>
      <h2 className="font-medium">{t('newMac.afterTitle')}</h2>
      <AfterChecks after={data.after} reload={reload} compact />
    </section>
  );
}

/** The whole page of a Mac that handed over to a new one (Core serves nothing else there). */
export function HandedOverPage({ at, idKnown }: { at: number | null; idKnown: boolean }) {
  const { t } = useTranslation();
  const when = useWhen();
  const [state, setState] = useState<'idle' | 'undoing' | 'failed'>('idle');
  const undo = async () => {
    if (!(await askConfirm(t('newMac.undoConfirm'), { danger: true, yes: t('newMac.undo') }))) return;
    setState('undoing');
    const e = await post('/api/move-mac/undo');
    if (e) return setState('failed');
    // Core restarts into its full self: the page loads again once it answers.
    setTimeout(() => location.reload(), 8_000);
  };
  return (
    <div className="mx-auto max-w-xl space-y-4 px-4 py-8 text-sm" data-handed-over>
      <div className="text-accent text-xl font-semibold">CineHarbor</div>
      <h1 className="text-lg font-medium">{t('newMac.handedTitle', { date: when(at) })}</h1>
      <p className="text-muted">{t('newMac.handedHelp')}</p>
      {!idKnown && <p className="text-xs text-amber-300">{t('newMac.handedNoId')}</p>}
      <Card>
        <ReadySteps />
      </Card>
      <div className="space-y-2">
        <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={state === 'undoing'} onClick={undo}>
          {t('newMac.undo')}
        </button>
        {state === 'undoing' && <p className="text-amber-300">{t('newMac.undoing2')}</p>}
        {state === 'failed' && <p className="text-xs text-amber-300">{t('newMac.undoFailed')}</p>}
      </div>
      <GuideButton />
      <ConfirmHost />
    </div>
  );
}
