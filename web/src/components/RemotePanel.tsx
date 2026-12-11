import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';

/** Remote access (home.<domain>) via Cloudflare Tunnel + Access, set up from one API token. */
export default function RemotePanel() {
  const { t } = useTranslation();
  const { data: s, reload } = usePoll(api.remoteStatus, 60_000); // asked again, so the card comes back by itself after no answer from home
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);
  if (!s) return null;

  const setup = async () => {
    setBusy(true);
    try {
      await api.remoteSetup(token, email, domain);
      setToken('');
    } finally {
      setBusy(false);
      reload();
    }
  };
  const input = 'bg-bg border-line focus:border-accent w-full rounded-lg border px-3 py-2 outline-none';

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      {s.configured ? (
        <>
          <div className="text-green-400">
            <p>✓ {t('remote.on')}</p>
            {s.hostname && (
              <p className="break-words">
                <a className="underline" dir="ltr" href={`https://${s.hostname}`} target="_blank" rel="noreferrer">
                  https://{s.hostname}
                </a>
              </p>
            )}
          </div>
          {!s.domain && (
            // Set up before the domain was asked for: ask once, only to show the address.
            <div className="flex flex-wrap gap-2">
              <input dir="ltr" className={`${input} min-w-0 flex-1`} placeholder={t('remote.domain')} value={domain} onChange={(e) => setDomain(e.target.value)} />
              <button className="border-line rounded-lg border px-3 py-1 text-xs" disabled={!domain.includes('.')} onClick={() => api.remoteSetDomain(domain).then(reload)}>
                {t('diagnostics.saveToken')}
              </button>
            </div>
          )}
          <p className="text-muted">{t('remote.onHint', { email: s.email ?? '' })}</p>
          <button
            className="text-muted text-xs underline"
            onClick={async () => {
              // Away from home this cuts the owner off, and turning it on again needs a new Cloudflare token.
              if (!(await askConfirm(t('remote.disableConfirm'), { danger: true, yes: t('remote.disableYes'), no: t('common.keep') }))) return;
              await api.remoteDisable().catch(() => {});
              reload();
            }}
          >
            {t('remote.disable')}
          </button>
        </>
      ) : (
        <>
          <p className="text-muted">{t('remote.intro', { host: domain.includes('.') ? `home.${domain.trim()}` : 'home.<domain>' })}</p>
          <ol className="text-muted list-decimal space-y-1 ps-5">
            <li>
              {t('remote.step1')}{' '}
              <a className="text-accent underline" href="https://one.dash.cloudflare.com/" target="_blank" rel="noreferrer">
                Cloudflare Zero Trust
              </a>
            </li>
            <li>
              {t('remote.step2')}{' '}
              <a className="text-accent underline" href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
                API Tokens
              </a>
            </li>
            <li>{t('remote.step3')}</li>
          </ol>
          <ul className="text-muted list-disc space-y-0.5 ps-5 text-xs" dir="ltr">
            <li>Account · Cloudflare Tunnel · Edit</li>
            <li>Account · Access: Apps and Policies · Edit</li>
            <li>Zone · DNS · Edit ({domain.trim() || t('remote.yourDomain')})</li>
          </ul>
          <input dir="ltr" className={input} placeholder={t('remote.domain')} value={domain} onChange={(e) => setDomain(e.target.value)} />
          <input dir="ltr" type="password" autoComplete="off" className={input} placeholder="Cloudflare API token" value={token} onChange={(e) => setToken(e.target.value)} />
          <input dir="ltr" type="email" className={input} placeholder={t('remote.email')} value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="bg-accent rounded-lg px-5 py-2 font-medium text-black disabled:opacity-40" disabled={busy || !token.trim() || !email.includes('@') || !domain.includes('.')} onClick={setup}>
            {busy ? t('remote.working') : t('remote.enable')}
          </button>
          {s.error && (
            <p className="text-xs text-red-400" dir="auto">
              {s.error}
              {/access|organization|zero trust/i.test(s.error) ? ` — ${t('remote.zeroTrustHint')}` : ''}
            </p>
          )}
        </>
      )}
    </div>
  );
}
