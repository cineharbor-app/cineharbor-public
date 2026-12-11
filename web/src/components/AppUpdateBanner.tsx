import { useTranslation } from 'react-i18next';
import { appBridge } from '../app/androidApp.ts';
import { useLatestAndroid } from '../app/latestAndroid.ts';

/** Inside the Android app: a newer app is out (separate from CineHarbor's own update for the Mac). */
export default function AppUpdateBanner() {
  const { t } = useTranslation();
  const b = appBridge();
  // Asked again when the page is shown again and soon after Core started or changed its version (app/latestAndroid.ts).
  const { data } = useLatestAndroid(!!b);
  if (!b || !data?.available || !data.versionCode || data.versionCode <= b.versionCode()) return null;
  if (b.updateState) {
    const st = b.updateState();
    // The app has not seen this version yet (it was open all along): tell it to look now. It then
    // downloads quietly and installs when the app is left — nothing to show or press.
    if (st === '') b.checkUpdates?.();
    if (st !== 'tap') return null;
  }
  return (
    <div className="flex flex-wrap items-center justify-center gap-3 bg-sky-500/15 px-4 py-2 text-sm">
      <span className="text-sky-300">📱 {t('androidApp.bannerAvailable', { version: data.version })}</span>
      <button className="rounded-md bg-sky-400 px-3 py-0.5 font-medium text-black" onClick={() => (b.updateApp ? b.updateApp() : b.openExternal(data.url!))}>
        {t('androidApp.bannerUpdate')}
      </button>
    </div>
  );
}
