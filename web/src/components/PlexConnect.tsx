import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';

/** Sign in to Plex (PIN flow, approved on plex.tv) → libraries created and auto-refresh enabled. */
export default function PlexConnect({ onConnected }: { onConnected?: () => void }) {
  const { t } = useTranslation();
  const { data: s, reload } = usePoll(api.plexStatus, 30_000);
  const [waiting, setWaiting] = useState(false);
  const [created, setCreated] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    setError(null);
    // Open the window synchronously (popup blockers), then point it at plex.tv.
    const win = window.open('about:blank', '_blank');
    try {
      const pin = await api.plexPin();
      if (win) win.location.href = pin.url;
      else window.location.href = pin.url;
      setWaiting(true);
      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        const r = await api.plexPinStatus(pin.id).catch(() => ({ done: false as const }));
        if (r.done) {
          setCreated(r.created ?? []);
          win?.close();
          reload();
          onConnected?.();
          return;
        }
      }
      setError(t('plex.timeout'));
    } catch (e) {
      win?.close();
      setError(String(e));
    } finally {
      setWaiting(false);
    }
  };

  if (!s) return null;

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      {!s.connected ? (
        <>
          <p className="text-muted">{t('plex.explain')}</p>
          <button className="rounded-lg bg-[#e5a00d] px-4 py-2 font-medium text-black disabled:opacity-50" disabled={waiting} onClick={connect}>
            {waiting ? t('plex.waiting') : t('plex.connect')}
          </button>
        </>
      ) : s.reachable === false ? (
        <p className="text-red-400">{t('plex.unreachable')}</p>
      ) : (
        <>
          <p className="text-green-400">
            ✓ {t('plex.connected', { server: s.server })}
          </p>
          <p className="text-muted">{t('plex.autoRefresh')}</p>
          {created && created.length > 0 && <p className="text-accent">{t('plex.created', { names: created.join(', ') })}</p>}
          <ul className="space-y-1">
            {s.libraries?.map((l) => (
              <li key={l.title + l.locations.join()} className="flex flex-wrap items-center gap-2">
                <span>{l.type === 'movie' ? '🎬' : l.type === 'show' ? '📺' : '•'}</span>
                <bdi>{l.title}</bdi>
                {l.ours && <span className="rounded bg-green-500/15 px-1.5 text-xs text-green-300">CineHarbor</span>}
                <bdi dir="ltr" className="text-muted max-w-full truncate text-xs">{l.locations.join(', ')}</bdi>
              </li>
            ))}
          </ul>
          {s.libraries?.some((l) => !l.ours) && (s.libraries.filter((l) => l.ours).length < 2) && (
            <button
              className="border-line rounded-lg border px-3 py-1.5 text-xs"
              onClick={async () => {
                const r = await api.plexEnsureLibraries().catch((e) => ({ created: [], errors: [String(e)] }));
                setCreated(r.created);
                setError(r.errors.length ? r.errors.join(' · ') : null);
                reload();
              }}
            >
              {t('plex.addFolders')}
            </button>
          )}
          {!!s.errors?.length && !error && <p className="text-xs text-red-400" dir="auto">{s.errors.join(' · ')}</p>}
          <button
            className="text-muted block text-xs underline"
            onClick={async () => {
              if (!(await askConfirm(t('plex.disconnectConfirm'), { danger: true, yes: t('common.disconnect'), no: t('common.keep') }))) return;
              await api.plexDisconnect().catch(() => {});
              reload();
            }}
          >
            {t('plex.disconnect')}
          </button>
        </>
      )}
      {error && <p className="text-red-400">{error}</p>}
    </div>
  );
}
