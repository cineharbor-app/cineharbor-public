import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';

interface Last { at: string; dir: string; files: string[]; errors: string[] }

/** Weekly backup of CineHarbor's and the engines' settings, with "Back up now". */
export default function BackupPanel() {
  const { t, i18n } = useTranslation();
  const { data, reload } = usePoll(() => fetch('/api/backup').then((r) => r.json() as Promise<{ dir: string; last: Last | null }>), 60_000);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    await fetch('/api/backup/run', { method: 'POST' }).catch(() => null);
    setBusy(false);
    reload();
  };
  if (!data) return null;
  return (
    <div className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('backup.help')}</p>
      {data.last ? (
        <div>
          <p>{t('backup.last', { at: new Date(data.last.at).toLocaleString(i18n.language) })}</p>
          <p className="text-muted text-xs break-words"><bdi dir="ltr">{data.last.files.join(', ')}</bdi></p>
          {data.last.errors.length > 0 && <p className="text-xs break-words text-amber-300" dir="ltr">{data.last.errors.join(' · ')}</p>}
        </div>
      ) : (
        <p>{t('backup.none')}</p>
      )}
      <p className="text-muted text-xs break-words"><bdi dir="ltr">{data.dir}</bdi></p>
      <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-60" disabled={busy} onClick={run}>
        {busy ? t('backup.running') : t('backup.now')}
      </button>
    </div>
  );
}
