import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';

/** Telegram bot setup: BotFather token → send any message to the bot → linked. */
export default function TelegramPanel() {
  const { t } = useTranslation();
  const { data: s, reload } = usePoll(api.telegramStatus, 60_000);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  if (!s) return null;

  const saveToken = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.telegramToken(token);
    } catch (e) {
      // Only Core's own refusal (400) means the token is wrong. No answer, or the tunnel's 502 while
      // CineHarbor restarts, means try again.
      setError(t(e instanceof ApiError && e.status === 400 ? 'telegram.invalid' : 'telegram.unreachable'));
      setBusy(false);
      return;
    }
    setToken('');
    reload();
    // Wait (up to 5 min) for the user to message the bot. A check that gets no answer (CineHarbor
    // restarting, Wi-Fi) does not end the wait.
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      if ((await api.telegramLink().catch(() => ({ linked: false }))).linked) break;
    }
    reload();
    setBusy(false);
  };

  const input = 'bg-bg border-line focus:border-accent w-full rounded-lg border px-3 py-2 outline-none';
  const prefs = s.prefs;

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      {!s.configured || !s.linked ? (
        <>
          <ol className="text-muted list-decimal space-y-1 ps-5">
            <li>
              {t('telegram.step1')}{' '}
              <a className="text-accent underline" href="https://t.me/BotFather" target="_blank" rel="noreferrer">
                @BotFather
              </a>
            </li>
            <li>{t('telegram.step2')}</li>
            <li>{t('telegram.step3')}</li>
          </ol>
          {!s.configured || !busy ? (
            <div className="flex gap-2">
              <input dir="ltr" className={input} placeholder="123456789:AA…" value={token} onChange={(e) => setToken(e.target.value)} />
              <button className="bg-accent shrink-0 rounded-lg px-4 font-medium text-black disabled:opacity-40" disabled={!token.trim() || busy} onClick={saveToken}>
                {t('telegram.connect')}
              </button>
            </div>
          ) : null}
          {s.configured && s.bot && (
            <p className="text-accent">
              {t('telegram.sendMessage')}{' '}
              <a className="underline" dir="ltr" href={`https://t.me/${s.bot}`} target="_blank" rel="noreferrer">
                @{s.bot}
              </a>
              {busy ? ' …' : ''}
            </p>
          )}
          {s.configured && !busy && (
            <button className="border-line rounded-lg border px-3 py-1 text-xs" onClick={() => api.telegramLink().then(reload)}>
              {t('telegram.checkAgain')}
            </button>
          )}
          {error && <p className="text-red-400">{error}</p>}
        </>
      ) : (
        <>
          <p className="text-green-400">
            ✓ {t('telegram.connected')} <bdi dir="ltr">@{s.bot}</bdi>
          </p>
          <p className="text-muted">{t('telegram.botHint')}</p>
          <div className="space-y-1.5">
            {(['downloaded', 'problems', 'operations', 'morning', 'weekly'] as const).map((k) => (
              <label key={k} className="flex items-center gap-2">
                <input type="checkbox" checked={prefs[k]} onChange={(e) => api.telegramPrefs({ [k]: e.target.checked }).then(reload)} />
                {t(`telegram.prefs.${k}`)}
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {s.bot && (
              <a className="bg-accent rounded-lg px-3 py-1 text-xs font-medium text-black" href={`https://t.me/${s.bot}`} target="_blank" rel="noreferrer">
                ✈ {t('telegram.open')}
              </a>
            )}
            <button className="border-line rounded-lg border px-3 py-1 text-xs" onClick={() => api.telegramTest().then(() => setTested(true))}>
              {tested ? `✓ ${t('telegram.sent')}` : t('telegram.test')}
            </button>
            <button
              className="text-muted text-xs underline"
              onClick={async () => {
                if (!(await askConfirm(t('telegram.disconnectConfirm'), { danger: true, yes: t('common.disconnect'), no: t('common.keep') }))) return;
                await api.telegramDisconnect().catch(() => {});
                reload();
              }}
            >
              {t('telegram.disconnect')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
