import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, isNoAnswer } from '../api.ts';

/** Opens the page where the key is created/copied (a clear button, not a small link). */
function KeyLink({ href, label }: { href: string; label: string }) {
  return (
    <a className="border-accent text-accent hover:bg-accent/10 inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-medium" href={href} target="_blank" rel="noreferrer">
      🔑 {label} ↗
    </a>
  );
}

/** Pastes the copied key into the field (when the browser allows reading the clipboard). */
function PasteButton({ onPaste }: { onPaste: (text: string) => void }) {
  const { t } = useTranslation();
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return null;
  return (
    <button
      type="button"
      className="border-line hover:border-muted shrink-0 rounded-lg border px-3 py-2 text-xs"
      onClick={async () => {
        const text = await navigator.clipboard.readText().catch(() => '');
        if (text.trim()) onPaste(text.trim());
      }}
    >
      📋 {t('setup.subtitles.paste')}
    </button>
  );
}

/** Optional subtitle site accounts (OpenSubtitles, SubDL, SubSource). Wizdom works without one. */
export default function SubtitleAccounts() {
  const { t } = useTranslation();
  const [os, setOs] = useState({ username: '', password: '' });
  const [keys, setKeys] = useState({ subdl: '', subsource: '' });
  const [has, setHas] = useState({ os: false, subdl: false, subsource: false });
  const [saved, setSaved] = useState(false);
  // The username as stored (null until the first answer): only a change is sent, so a load that failed
  // or has not answered yet never switches the OpenSubtitles account off with an empty name.
  const [storedUser, setStoredUser] = useState<string | null>(null);
  /** Saved, but subtitles are not running now (a library copy, the engines stopped): it applies when they start. */
  const [later, setLater] = useState<'accounts' | 'gemini' | null>(null);
  const [saveFailed, setSaveFailed] = useState<string | null>(null);
  const [gem, setGem] = useState({ key: '', has: false, model: null as string | null, busy: false, error: null as string | null });

  // The fields show only once home has answered: empty fields after a load that failed (away from home) looked
  // like no account was saved, and Save the natural next step. Until then one line, and a new try every few seconds.
  const [loaded, setLoaded] = useState(false);
  // Why the last try failed: home did not answer (away, restarting), or home answered with an error.
  const [failed, setFailed] = useState<'away' | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (loaded) return;
    let alive = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    api.subtitleAccounts().then((a) => {
      if (!alive) return;
      setHas({ os: a.opensubtitles, subdl: a.subdl, subsource: a.subsource });
      setGem((g) => ({ ...g, has: a.gemini, model: a.geminiModel }));
      setOs((x) => ({ ...x, username: a.opensubtitlesUsername }));
      setStoredUser(a.opensubtitlesUsername);
      setLoaded(true);
    }).catch((e) => {
      if (!alive) return;
      setFailed(isNoAnswer(e) ? 'away' : 'error');
      retry = setTimeout(() => setAttempt((n) => n + 1), 5000);
    });
    return () => {
      alive = false;
      clearTimeout(retry);
    };
  }, [attempt, loaded]);

  const save = async () => {
    const sendUser = (storedUser === null ? !!os.username : os.username !== storedUser) || (!!os.password && !!os.username);
    setSaveFailed(null);
    let r: Awaited<ReturnType<typeof api.saveSubtitleAccounts>>;
    try {
      r = await api.saveSubtitleAccounts({
        ...(sendUser ? { opensubtitlesUsername: os.username } : {}),
        ...(os.password ? { opensubtitlesPassword: os.password } : {}),
        ...(keys.subdl ? { subdlApiKey: keys.subdl } : {}),
        ...(keys.subsource ? { subsourceApiKey: keys.subsource } : {}),
      });
    } catch (e) {
      // Nothing was cleared from the fields: the same tap can be tried again.
      setSaveFailed(isNoAnswer(e) ? t('failure.unreachable') : t('setup.subtitles.saveFailed'));
      return;
    }
    if (sendUser) setStoredUser(os.username);
    setHas((h) => ({ os: sendUser ? !!os.username : h.os, subdl: h.subdl || !!keys.subdl, subsource: h.subsource || !!keys.subsource }));
    setKeys({ subdl: '', subsource: '' });
    setSaved(true);
    setLater(r.applied === false ? 'accounts' : null);
  };

  const saveGemini = async (key: string) => {
    setGem((g) => ({ ...g, busy: true, error: null }));
    try {
      const r = await api.saveGeminiKey(key);
      setGem({ key: '', has: !!r.model, model: r.model, busy: false, error: null });
      setLater(r.applied === false ? 'gemini' : null);
    } catch (e) {
      const code = e instanceof Error ? e.message : String(e);
      setGem((g) => ({ ...g, busy: false, error: t(code === 'gemini_key_invalid' ? 'setup.subtitles.geminiInvalid' : 'setup.subtitles.geminiFailed', { error: code }) }));
    }
  };

  const input = 'bg-bg border-line focus:border-accent w-full rounded-lg border px-3 py-2 outline-none';
  if (!loaded) return <p className="text-muted text-sm">{failed === 'away' ? t('offline.card') : failed ? t('setup.subtitles.loadFailed') : t('common.loading')}</p>;
  return (
    <div className="space-y-4">
      <div className="bg-panel border-line space-y-2 rounded-xl border p-4">
        <div className="flex items-center justify-between">
          <span className="font-medium">{t('setup.subtitles.opensubtitles')}</span>
          {has.os && <span className="text-xs text-green-400">✓</span>}
        </div>
        <a className="text-accent text-xs underline" href="https://www.opensubtitles.com/en/users/sign_up" target="_blank" rel="noreferrer">
          {t('setup.subtitles.osHelp')}
        </a>
        <div className="grid gap-2 sm:grid-cols-2">
          <input dir="ltr" className={input} placeholder={t('setup.subtitles.username')} value={os.username} onChange={(e) => (setSaved(false), setOs({ ...os, username: e.target.value }))} />
          <input dir="ltr" type="password" className={input} placeholder={has.os ? '••••••' : t('setup.subtitles.password')} value={os.password} onChange={(e) => (setSaved(false), setOs({ ...os, password: e.target.value }))} />
        </div>
      </div>
      {(
        [
          ['subdl', 'https://subdl.com/panel/api'],
          ['subsource', 'https://subsource.net/dashboard/api'],
        ] as const
      ).map(([k, url]) => (
        <div key={k} className="bg-panel border-line space-y-2 rounded-xl border p-4">
          <div className="flex items-center justify-between">
            <span className="font-medium">{t(`setup.subtitles.${k}`)}</span>
            {has[k] && <span className="text-xs text-green-400">✓</span>}
          </div>
          <p className="text-muted text-xs">{t(`setup.subtitles.${k}Help`)}</p>
          <KeyLink href={url} label={t(`setup.subtitles.${k}Link`)} />
          <div className="flex gap-2">
            <input
              dir="ltr"
              type="password"
              className={`${input} min-w-0 flex-1`}
              placeholder={has[k] ? '••••••' : t('setup.subtitles.apiKey')}
              value={keys[k]}
              onChange={(e) => (setSaved(false), setKeys({ ...keys, [k]: e.target.value }))}
            />
            <PasteButton onPaste={(v) => (setSaved(false), setKeys((x) => ({ ...x, [k]: v })))} />
          </div>
        </div>
      ))}
      <button className="bg-accent rounded-lg px-5 py-2 font-medium text-black" onClick={save}>
        {saved ? `✓ ${t('setup.subtitles.saved')}` : t('setup.subtitles.save')}
      </button>
      {later === 'accounts' && <p className="text-muted text-xs">{t('setup.subtitles.savedLater')}</p>}
      {saveFailed && <p className="text-xs text-red-400">{saveFailed}</p>}

      {/* Gemini: translating into Hebrew, only when asked for a movie/episode. Saved on its own (the key is checked). */}
      <div className="bg-panel border-line space-y-2 rounded-xl border p-4">
        <div className="flex items-center justify-between">
          <span className="font-medium">{t('setup.subtitles.gemini')}</span>
          {gem.has && <span className="ms-2 shrink-0 text-xs whitespace-nowrap text-green-400">✓ <bdi dir="ltr">{gem.model}</bdi></span>}
        </div>
        <p className="text-muted text-xs">{t('setup.subtitles.geminiHelp')}</p>
        <KeyLink href="https://aistudio.google.com/apikey" label={t('setup.subtitles.geminiLink')} />
        <div className="flex flex-wrap gap-2">
          <input
            dir="ltr"
            type="password"
            className={`${input} min-w-0 flex-1`}
            placeholder={gem.has ? '••••••' : t('setup.subtitles.apiKey')}
            value={gem.key}
            onChange={(e) => setGem({ ...gem, key: e.target.value, error: null })}
          />
          <PasteButton onPaste={(v) => setGem((g) => ({ ...g, key: v, error: null }))} />
          <button className="bg-accent rounded-lg px-4 py-2 text-sm font-medium text-black disabled:opacity-50" disabled={gem.busy || !gem.key.trim()} onClick={() => saveGemini(gem.key)}>
            {gem.busy ? '…' : t('setup.subtitles.geminiSave')}
          </button>
          {gem.has && (
            <button className="text-muted px-2 text-xs underline" disabled={gem.busy} onClick={() => saveGemini('')}>
              {t('setup.subtitles.geminiRemove')}
            </button>
          )}
        </div>
        {gem.error && <p className="text-xs text-red-400">{gem.error}</p>}
        {later === 'gemini' && <p className="text-muted text-xs">{t('setup.subtitles.savedLater')}</p>}
      </div>
    </div>
  );
}
