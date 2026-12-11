import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Kind } from '../api.ts';
import { appBridge } from '../app/androidApp.ts';
import { shareOut, shareSaid } from '../share.ts';
import { showToast } from './Toast.tsx';

/** The page's ways to share, read when tapped (the Android app's bridge, the browser's share sheet, the clipboard). */
const env = () => ({
  app: appBridge(),
  share: typeof navigator.share === 'function' ? (d: { title?: string; text?: string }) => navigator.share(d) : undefined,
  copy: navigator.clipboard?.writeText ? (t: string) => navigator.clipboard.writeText(t) : undefined,
});

/**
 * One tap: Core is asked for the text (only now: it asks the download program about the torrent), then it goes to the
 * share sheet. A private-site download, or one whose torrent is gone, says so in plain words and shares nothing.
 */
export function useShare() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const share = async (kind: Kind, id: number, episodeId?: number | null) => {
    if (busy) return;
    setBusy(true);
    try {
      const a = await api.share(kind, id, episodeId).catch(() => null);
      const outcome = a?.ok ? await shareOut(a.title, a.text, env()) : undefined;
      const said = shareSaid(a, outcome);
      if (said) showToast(t(said.key), { error: said.error });
    } finally {
      setBusy(false);
    }
  };
  return { busy, share };
}

/** "Share" as a small button (a film's page, an episode's download panel). */
export default function ShareButton({ kind, id, episodeId, className }: { kind: Kind; id: number; episodeId?: number | null; className?: string }) {
  const { t } = useTranslation();
  const { busy, share } = useShare();
  return (
    <button data-share className={className ?? 'border-line rounded-lg border px-4 py-1.5 text-sm disabled:opacity-50'} disabled={busy} onClick={() => void share(kind, id, episodeId)}>
      {busy ? '…' : `↗ ${t('share.button')}`}
    </button>
  );
}
