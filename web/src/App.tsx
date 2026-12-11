import { useEffect, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ApiError, api, type Settings } from './api.ts';
import { makeVpnPicture } from './vpnpicture.ts';
import { applyLanguage } from './i18n/index.ts';
import Layout from './components/Layout.tsx';
import { ContentLang } from './content.tsx';
import HomePage from './pages/HomePage.tsx';
import MediaPage from './pages/MediaPage.tsx';
import PreviewPage from './pages/PreviewPage.tsx';
import WatchPage from './pages/WatchPage.tsx';
import WatchedPage from './pages/WatchedPage.tsx';
import SkippedPage from './pages/SkippedPage.tsx';
import MovieDetailPage from './pages/MovieDetailPage.tsx';
import ShowDetailPage from './pages/ShowDetailPage.tsx';
import OrganizePage from './pages/OrganizePage.tsx';
import FlightPage from './pages/FlightPage.tsx';
import SettingsPage from './pages/SettingsPage.tsx';
import Setup from './pages/Setup.tsx';
import { HandedOverPage } from './components/MoveMac.tsx';

export default function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [trying, setTrying] = useState(true);
  // The page's picture of the VPN: written only by the answer of the page's latest VPN read or request
  // (web/src/vpnpicture.ts). Kept here, so a request with no answer is still followed after Settings is left.
  // A request that was out or got no answer when the page was loaded again is "not known" again (its tag, the time,
  // who sent it and the tag it was made on are kept, in the browser's session storage), and the reads that decide it
  // begin at once.
  const [vpn] = useState(() => makeVpnPicture({ read: (signal) => api.vpnRead(signal), use: (body, signal) => api.useVpn(body, signal) }));
  useEffect(() => vpn.start(), []);
  // The page's copy of the VPN choice (the row, the badge of the layout) follows the picture.
  useEffect(
    () =>
      vpn.subscribe(() => {
        const pic = vpn.snapshot().pic;
        if (pic) setSettings((s) => (s && s.vpn !== pic.vpn ? { ...s, vpn: pic.vpn } : s));
      }),
    [],
  );

  const load = () => {
    setTrying(true);
    api
      // A tunnel that never answers would leave the app name on screen for minutes: give up after 20 s.
      .settings(AbortSignal.timeout(20_000))
      .then((s) => {
        setSettings(s);
        // Remembered for the screen shown when home cannot be reached next time (it has no settings to read).
        try {
          localStorage.setItem('cineharbor.lang', s.language);
        } catch {
          /* private window: the phone's language is used instead */
        }
      })
      .catch(setError)
      .finally(() => setTrying(false));
  };
  useEffect(load, []);
  // Away from home the Mac or the internet may come back any minute: keep trying by itself.
  useEffect(() => {
    if (settings || !error) return;
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, [settings, !!error]);

  // The app updates itself in the background; an open tab would keep running the old UI.
  // Reload as soon as the server reports a different version than the one this page loaded with.
  useEffect(() => {
    let loaded: string | null = null;
    const id = setInterval(() => {
      api
        .version()
        .then(({ version }) => {
          if (loaded === null) loaded = version;
          else if (version !== loaded) location.reload();
        })
        .catch(() => {});
    }, 30_000);
    api.version().then(({ version }) => (loaded ??= version)).catch(() => {});
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (settings) applyLanguage(settings.language);
  }, [settings?.language]);

  // The answer of any other change (the language, a select of the Settings page) never writes the VPN choice: a slow
  // one, sent before a VPN request and answered after it, would take the row back. Only the picture writes it.
  const update = async (patch: Partial<Settings>) => {
    const s = await api.updateSettings(patch);
    setSettings((now) => (now ? { ...s, vpn: now.vpn } : s));
  };
  const setRules = (rules: Settings['rules']) => setSettings((s) => (s ? { ...s, rules } : s));

  if (!settings) return <Unreachable error={error} trying={trying} retry={load} />;

  // A Mac that handed over to a new one: nothing else of Core answers there.
  if (settings.handedOver) return <HandedOverPage at={settings.handedOver.at} idKnown={settings.handedOver.idKnown} />;

  if (!settings.setupComplete) return <Setup settings={settings} update={update} vpn={vpn} />;

  return (
    <ContentLang.Provider value={settings.contentLanguage ?? 'he'}>
    <Routes>
      <Route element={<Layout settings={settings} update={update} />}>
        <Route index element={<HomePage />} />
        <Route path="watched" element={<WatchedPage />} />
        <Route path="movies" element={<MediaPage kind="movie" />} />
        <Route path="tv" element={<MediaPage kind="tv" />} />
        <Route path="movies/:id" element={<MovieDetailPage />} />
        <Route path="tv/:id" element={<ShowDetailPage />} />
        <Route path="skipped" element={<SkippedPage />} />
        <Route path="preview/:kind/:tmdbId" element={<PreviewPage />} />
        <Route path="watch/:key" element={<WatchPage />} />
        <Route path="organize" element={<OrganizePage />} />
        <Route path="offline" element={<FlightPage />} />
        <Route path="settings" element={<SettingsPage settings={settings} update={update} vpn={vpn} onRulesSaved={setRules} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
    </ContentLang.Provider>
  );
}

/** Before the first answer from home: the app's name while waiting, then a plain "can't reach" screen with a retry. */
function Unreachable({ error, trying, retry }: { error: unknown; trying: boolean; retry: () => void }) {
  const { t } = useTranslation();
  useEffect(() => {
    let lang: string | null = null;
    try {
      lang = localStorage.getItem('cineharbor.lang');
    } catch {
      /* not available */
    }
    applyLanguage(lang === 'he' || lang === 'en' ? lang : navigator.language.startsWith('he') ? 'he' : 'en');
  }, []);
  if (!error)
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4">
        <div className="text-accent text-xl font-semibold">CineHarbor</div>
        <div className="border-line border-t-accent h-8 w-8 animate-spin rounded-full border-2" aria-label={t('common.loading')} />
      </div>
    );
  // The answer of Core itself (not the connection) is kept, small, for a diagnosis.
  const code = error instanceof ApiError ? error.code : null;
  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-3 px-4 text-center">
      <div className="text-accent text-xl font-semibold">CineHarbor</div>
      <h1 className="text-lg font-medium">{t('offline.title')}</h1>
      <p className="text-muted text-sm">{t('offline.why')}</p>
      <button className="bg-accent mt-2 rounded-lg px-4 py-2 text-sm text-black disabled:opacity-50" disabled={trying} onClick={retry}>
        {trying ? t('offline.retrying') : t('offline.retry')}
      </button>
      <p className="text-muted text-xs">{t('offline.auto')}</p>
      {code && (
        <p dir="ltr" className="text-muted text-xs">
          {code}
        </p>
      )}
    </div>
  );
}
