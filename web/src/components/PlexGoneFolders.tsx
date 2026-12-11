import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { isolate } from '../diskguards.ts';

/** A Plex library folder on a disk that is gone, as Core offers it (plex/gonefolders.ts). */
export interface GoneFolder {
  section: string;
  sectionTitle: string;
  kind: string;
  folder: string;
  disk: string;
}
type GoneLook = { state: 'none' } | { state: 'found'; folders: GoneFolder[] } | { state: 'not_known'; why: string };

const OUTCOMES = ['plex_no_answer', 'plex_kept', 'plex_dropped', 'not_offered', 'busy'] as const;

/**
 * On the library disks card: "Plex still looks in a folder on a disk that is gone", with "Remove it from Plex" for each
 * such folder. Shown only when Core found one; Core never removes it by itself, and refuses a folder it no longer
 * offers (a disk came back, or a library disk is away). Nothing is shown while it is not known.
 */
export default function PlexGoneFolders({ onChange }: { onChange?: () => void }) {
  const { t } = useTranslation();
  const [tick, setTick] = useState(0);
  // Core keeps its look two minutes: asking more often than once a minute brings nothing new.
  const { data } = usePoll(() => fetch('/api/library-disks/plex-gone').then((r) => (r.ok ? (r.json() as Promise<GoneLook>) : Promise.reject(new Error(String(r.status))))), 60_000, [tick]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const folders = data?.state === 'found' ? data.folders : [];
  if (!folders.length && !msg) return null;

  const remove = async (f: GoneFolder) => {
    if (!(await askConfirm(t('disks.plexGone.confirm', { folder: isolate(f.folder), library: isolate(f.sectionTitle) }), { yes: t('disks.plexGone.remove') }))) return;
    setBusy(true);
    setMsg(null);
    const res = await fetch('/api/library-disks/plex-gone/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ section: f.section, folder: f.folder }) }).catch(() => null);
    const b = (await res?.json().catch(() => ({}))) as { outcome?: string; scanAsked?: boolean; error?: string } | undefined;
    const code = res?.ok ? b?.outcome : b?.error;
    if (code === 'done') setMsg({ ok: true, text: t(b?.scanAsked ? 'disks.plexGone.done' : 'disks.plexGone.doneNoScan') });
    else if ((OUTCOMES as readonly string[]).includes(code ?? '')) setMsg({ ok: false, text: t(`disks.plexGone.${code as (typeof OUTCOMES)[number]}`) });
    // No answer from CineHarbor itself: whether Plex was changed is not known; the next look will show it.
    else setMsg({ ok: false, text: t('disks.plexGone.notAnswered') });
    setBusy(false);
    setTick((x) => x + 1);
    onChange?.();
  };

  return (
    <div className="space-y-2 rounded-lg border border-amber-500/40 p-3" data-plex-gone>
      {folders.length > 0 && (
        <>
          <p className="font-medium text-amber-300">{t('disks.plexGone.title')}</p>
          <p className="text-muted text-xs">{t('disks.plexGone.help')}</p>
          <ul className="space-y-2">
            {folders.map((f) => (
              <li key={`${f.section}\n${f.folder}`} className="flex flex-wrap items-center gap-2">
                <div className="w-full min-w-0 sm:w-auto sm:flex-1">
                  <bdi className="block text-xs break-words rtl:text-right" dir="ltr">
                    {f.folder}
                  </bdi>
                  <span className="text-muted block text-xs">{t('disks.plexGone.inLibrary', { library: isolate(f.sectionTitle) })}</span>
                </div>
                <button className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={busy} onClick={() => void remove(f)}>
                  {t('disks.plexGone.remove')}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {msg && <p className={`text-xs ${msg.ok ? 'text-green-400' : 'text-red-400'}`}>{msg.text}</p>}
    </div>
  );
}
