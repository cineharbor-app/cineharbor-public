import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { sendAndWait, sendStatus, type SendStatus } from '../diagsend.ts';
import { useTranslation } from 'react-i18next';
import { askConfirm } from './ConfirmDialog.tsx';

/** Downloads — or sends for analysis — a full system report (settings, engines, queue, logs) with secrets removed. */
export default function DiagnosticsPanel() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  const [remote, setRemote] = useState<{ configured: boolean; repo: string | null } | null>(null);
  const [token, setToken] = useState('');
  const [send, setSend] = useState<{ state: 'idle' | 'busy' | 'sent' | 'error'; text?: string }>({ state: 'idle' });

  const [auto, setAuto] = useState<{ enabled: boolean; last: string | null } | null>(null);
  const loadRemote = () => fetch('/api/diagnostics/remote').then((r) => r.json()).then(setRemote).catch(() => {});
  const loadAuto = () => fetch('/api/diagnostics/auto').then((r) => r.json()).then(setAuto).catch(() => {});
  useEffect(() => {
    void loadRemote();
    void loadAuto();
  }, []);
  const toggleAuto = async (enabled: boolean) => {
    await api.updateSettings({ autoDiagnostics: enabled }).catch(() => null);
    void loadAuto();
  };

  const download = async () => {
    setState('busy');
    try {
      const res = await fetch('/api/diagnostics');
      if (!res.ok) throw new Error(String(res.status));
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'cineharbor-diagnostics.txt';
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setState('idle');
    } catch {
      setState('error');
    }
  };

  const [saveError, setSaveError] = useState<string | null>(null);
  const removeToken = async () => {
    if (await askConfirm(t('diagnostics.removeTokenConfirm'), { danger: true, yes: t('common.remove'), no: t('common.keep') })) await saveToken('');
  };
  const saveToken = async (value: string) => {
    const res = await fetch('/api/diagnostics/remote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: value }) }).catch(() => null);
    const body = (await res?.json().catch(() => ({}))) as { error?: string };
    setSaveError(res?.ok ? null : body.error === 'repo_not_found' ? t('diagnostics.repoNotFound') : body.error === 'token_rejected' ? t('diagnostics.tokenRejected') : (body.error ?? t('diagnostics.sendFailed')));
    if (res?.ok) setToken('');
    await loadRemote();
  };

  const show = (s: SendStatus) => {
    if (s.state === 'sending') setSend({ state: 'busy' });
    else if (s.state === 'sent') {
      setSend({ state: 'sent', text: s.folder });
      void loadAuto();
    } else if (s.state === 'failed') setSend({ state: 'error', text: s.error === 'token_rejected' ? t('diagnostics.tokenRejected') : s.error === 'timeout' ? t('diagnostics.sendTimeout') : s.error === 'interrupted' ? t('diagnostics.sendInterrupted') : (s.error ?? '') });
  };
  const sendNow = () => void sendAndWait(show);
  // A send started earlier (or before the phone left the app) is still going: follow it.
  useEffect(() => {
    void sendStatus().then((s) => {
      if (s?.state === 'sending') void sendAndWait(show, { start: false });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="bg-panel border-line space-y-4 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('diagnostics.help')}</p>

      {remote?.configured ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-60" disabled={send.state === 'busy'} onClick={sendNow}>
              {send.state === 'busy' ? t('diagnostics.sending') : t('diagnostics.send')}
            </button>
            {send.state === 'sent' && <span className="text-green-400">✓ {t('diagnostics.sent')}</span>}
            {send.state === 'error' && <span className="min-w-0 break-words text-red-400">{t('diagnostics.sendFailed')} {send.text}</span>}
          </div>
          {remote.repo && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <bdi dir="ltr" className="text-muted min-w-0 break-all">{remote.repo}</bdi>
              <button className="text-muted underline" onClick={() => void removeToken()}>
                {t('diagnostics.removeToken')}
              </button>
            </div>
          )}
          {!remote.repo && (
            <button className="text-muted text-xs underline" onClick={() => void removeToken()}>
              {t('diagnostics.removeToken')}
            </button>
          )}
          {auto && (
            <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" className="mt-0.5" checked={auto.enabled} onChange={(e) => toggleAuto(e.target.checked)} />
              <span>
                {t('diagnostics.auto')}
                {auto.last && <span className="text-muted block">{t('diagnostics.autoLast', { at: new Date(auto.last).toLocaleString(i18n.language) })}</span>}
              </span>
            </label>
          )}
        </div>
      ) : remote ? (
        <div className="space-y-2">
          <p>{t('diagnostics.setupSend')}</p>
          <ol className="text-muted list-decimal space-y-1 ps-5">
            <li>
              {t('diagnostics.step1')}{' '}
              <a className="text-accent underline" href="https://github.com/new" target="_blank" rel="noreferrer">github.com/new</a>
            </li>
            <li>
              {t('diagnostics.step2')}{' '}
              <a className="text-accent underline" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">
                {t('diagnostics.newToken')}
              </a>
            </li>
            <li>{t('diagnostics.step3')}</li>
          </ol>
          <div className="flex flex-wrap gap-2">
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="github_pat_…"
              dir="ltr"
              className="bg-bg border-line min-w-0 flex-1 rounded-lg border px-3 py-1.5"
            />
            <button className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-60" disabled={!token.trim()} onClick={() => saveToken(token)}>
              {t('diagnostics.saveToken')}
            </button>
          </div>
          {saveError && <p className="text-xs text-red-400">{saveError}</p>}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={state === 'busy'} onClick={download}>
          {state === 'busy' ? t('diagnostics.busy') : t('diagnostics.download')}
        </button>
        {state === 'error' && <span className="text-red-400">{t('diagnostics.error')}</span>}
      </div>
    </div>
  );
}
