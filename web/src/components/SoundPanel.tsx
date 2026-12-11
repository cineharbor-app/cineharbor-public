import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, isNoAnswer, type PlexSound } from '../api.ts';
import { usePoll } from '../hooks.ts';

/**
 * Settings, under Plex: "When a file has several sound tracks, choose English" (plex/sound.ts in Core). Saved at
 * once: the value tapped is shown while the save is on its way; then the card shows what home answered, and after
 * it every newer answer of its poll (a change made on another device, a new count). A save that failed says whether
 * home refused it or no answer came back, and the card reads home again; that line stays with that read's answer
 * (the switch it speaks of) and goes when a newer answer of home is shown, which then says what is true by itself.
 */
export default function SoundPanel() {
  const { t } = useTranslation();
  const { data, apply } = usePoll(() => api.plexSound(), 60_000);
  const [saving, setSaving] = useState<boolean | null>(null);
  // `with`: the answer of home shown with the line; another one shown after it takes the line away.
  const [failed, setFailed] = useState<{ kind: 'refused' | 'noAnswer'; with: PlexSound | null } | null>(null);
  const shown = useRef(data);
  shown.current = data;
  useEffect(() => {
    if (failed && data !== failed.with) setFailed(null);
  }, [data, failed]);
  if (!data) return null;
  const save = async (enabled: boolean) => {
    setSaving(enabled);
    setFailed(null);
    try {
      // Shown as the poll's own answer: a poll asked before the save is dropped, every one asked after it is taken.
      apply(await api.setPlexSound(enabled));
      setSaving(null);
    } catch (e) {
      // Home answered "no", or no answer came back (it may have been saved): either way, read what home holds.
      const kind = isNoAnswer(e) ? 'noAnswer' : 'refused';
      const before = shown.current;
      // A poll asked before the failure is dropped (it may answer later and is not newer than it).
      if (before) apply(before);
      setSaving(null);
      setFailed({ kind, with: before });
      const fresh = await api.plexSound().catch(() => null);
      // The line stays with this read's answer, unless a tap or a newer answer of the poll came meanwhile (then this
      // older answer is not shown over it).
      if (fresh && shown.current === before) {
        apply(fresh);
        setFailed((f) => (f && f.with === before ? { kind, with: fresh } : f));
      }
    }
  };
  const enabled = saving ?? data.enabled;
  return (
    <div className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm">
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5" checked={enabled} disabled={saving !== null} onChange={(e) => void save(e.target.checked)} />
        <span>{t('plexSound.enabled')}</span>
      </label>
      <p className="text-muted">{t('plexSound.help')}</p>
      {data.chosen > 0 && <p className="text-xs">{data.chosen === 1 ? t('plexSound.chosenOne') : t('plexSound.chosenMany', { n: data.chosen })}</p>}
      {failed && <p className="text-xs text-red-400">{t(failed.kind === 'refused' ? 'plexSound.saveRefused' : 'plexSound.saveNoAnswer')}</p>}
    </div>
  );
}
