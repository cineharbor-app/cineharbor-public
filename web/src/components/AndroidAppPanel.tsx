import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { appBridge } from '../app/androidApp.ts';
import { useLatestAndroid } from '../app/latestAndroid.ts';

/** Settings → Android app: download, open with this home's settings, and updates for the installed app. */
export default function AndroidAppPanel() {
  const { t } = useTranslation();
  // The newest app: asked again when the page is shown again, after no answer within seconds, and soon after Core
  // started or changed its version (app/latestAndroid.ts): a card that says "latest" about an older app misleads.
  const { data: latest, error: latestError } = useLatestAndroid();
  const { data: setup } = usePoll(() => fetch('/api/app/setup').then((r) => r.json() as Promise<{ lan: string | null; remote: string | null }>), latestError ? 15_000 : 600_000);
  const b = appBridge();
  const link = setup ? `cineharbor://setup?${new URLSearchParams(Object.entries({ lan: setup.lan ?? '', remote: setup.remote ?? '' }).filter(([, v]) => v)).toString()}` : null;

  if (b) {
    const newer = latest?.available && latest.versionCode && latest.versionCode > b.versionCode();
    return (
      <div className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm">
        <p>{t('androidApp.installed', { version: b.version() })}</p>
        {newer && b.updateState?.() === 'silent' ? (
          <p className="text-muted text-xs">{t('androidApp.autoUpdate', { version: latest!.version })}</p>
        ) : newer ? (
          <button className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black" onClick={() => (b.updateApp ? b.updateApp() : b.openExternal(latest!.url!))}>
            {t('androidApp.update', { version: latest!.version })}
          </button>
        ) : latest ? (
          <p className="text-muted text-xs">{t('androidApp.upToDate')}</p>
        ) : (
          // Not known while home does not answer: never "latest" without the answer, and nothing while it loads.
          !!latestError && <p className="text-muted text-xs">{t('androidApp.cannotCheck')}</p>
        )}
      </div>
    );
  }
  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('androidApp.help')}</p>
      {latest?.available && latest.url ? (
        <ol className="list-decimal space-y-2 ps-5">
          <li>
            <a className="bg-accent inline-block rounded-lg px-4 py-1.5 font-medium text-black" href={latest.url}>
              ⬇ {t('androidApp.download', { version: latest.version })}
            </a>
            <div className="text-muted mt-1 text-xs">{t('androidApp.unknownSources')}</div>
          </li>
          <li>
            {link ? (
              <a className="border-line inline-block rounded-lg border px-4 py-1.5" href={link}>
                {t('androidApp.openWithSettings')}
              </a>
            ) : (
              t('androidApp.typeAddress')
            )}
            <div className="text-muted mt-1 text-xs">{t('androidApp.settingsNote')}</div>
          </li>
        </ol>
      ) : latest ? (
        <p className="text-amber-300">{t('androidApp.notYet')}</p>
      ) : (
        !!latestError && <p className="text-muted">{t('androidApp.cannotCheckDownload')}</p>
      )}
    </div>
  );
}
