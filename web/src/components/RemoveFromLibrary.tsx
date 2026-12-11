import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { askConfirm } from './ConfirmDialog.tsx';
import { overlays } from '../overlayback.ts';
import RawDetails from './RawDetails.tsx';
import { removeFailText, removeFailDetail } from '../api.ts';
import StopAndRemove, { type StopRemoveDone } from './StopAndRemove.tsx';
import { actionOnPage, isolate, playingRefusal, type Playing } from '../stopremove.ts';
import { libraryChanged, useNowPlaying } from '../nowplaying.ts';

/**
 * "Remove from library" for a movie or show, with what to do with its files. While the title plays on a TV (the mini
 * player's last look): "Stop and remove…" above it, with a line that says why; "Remove from library…" stays (its window
 * refuses with the files and allows keeping them). A refusal because it plays looks at what plays at once, and offers
 * "stop and remove" only for a TV the page can stop (docs/STATE-MACHINES.md 2.19, 14.23).
 */
export default function RemoveFromLibrary({ kind, id, title, onChanged }: { kind: 'movie' | 'tv'; id: number; title: string; onChanged?: () => void }) {
  const { t } = useTranslation();
  const nav = useNavigate();
  const nowPlaying = useNowPlaying();
  const here = actionOnPage(nowPlaying, kind, id);
  const [asking, setAsking] = useState<Playing | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<'unsorted' | 'delete' | 'keep'>('unsorted');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState<string | null>(null);
  // After a refusal because it plays: the viewing the page can stop (from a fresh look at what plays), or none.
  const [offer, setOffer] = useState<Playing | null>(null);
  // Which removal the look at what plays answers: a look that comes back after another tap changes nothing.
  const tries = useRef(0);

  const remove = async () => {
    if (files === 'delete' && !(await askConfirm(t('remove.confirmDelete', { title }), { danger: true }))) return;
    setBusy(true);
    setError(null);
    setRaw(null);
    setOffer(null);
    const mine = ++tries.current;
    const res = await fetch('/api/library/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind, id, files }) }).catch(() => null);
    const body = ((await res?.json().catch(() => ({}))) ?? {}) as { error?: string; folder?: string; tv?: string; player?: string };
    // Refused because it plays: the sentence at once, in its form without the offer; what plays is looked at at once
    // (not at the mini player's next look), and when the TV of the refusal is one the page can stop, the sentence
    // takes its offer form and the offer is shown under it.
    if (body.error === 'playing') {
      setBusy(false);
      setError(playingRefusal(t, body, null, kind, id).sentence);
      const list = await fetch('/api/tvs/now', { signal: AbortSignal.timeout(20_000) })
        .then((r) => (r.ok ? (r.json() as Promise<Playing[]>) : null))
        .catch(() => null);
      if (mine !== tries.current) return;
      const r = playingRefusal(t, body, Array.isArray(list) ? list : null, kind, id);
      if (!r.offer) return;
      setError(r.sentence);
      setOffer(r.offer);
      return;
    }
    setBusy(false);
    // To the list through the helper's one way of leaving (overlayback.ts `leave`): after a yes to the question,
    // its back may still be on its way, and a page change made before it lands is undone by it.
    if (res?.ok) return overlays().leave(() => nav(kind === 'movie' ? '/movies' : '/tv'));
    // A plain sentence; the file system's own words (EACCES, the path) only under "Details".
    setError(removeFailText(t, res ?? null, body.error ?? '', body));
    setRaw(removeFailDetail(body));
  };

  /** Stopped and removed: a film or show goes back to its list, as after a plain removal; one episode: the page stays. */
  const stopRemoved = (d: StopRemoveDone) => {
    setAsking(null);
    if (!d.episode) return overlays().leave(() => nav(kind === 'movie' ? '/movies' : '/tv'));
    libraryChanged(d.kind, d.id);
    onChanged?.();
  };
  const question = asking && (
    <StopAndRemove
      playing={asking}
      onCancel={() => setAsking(null)}
      onDone={stopRemoved}
      onFailed={(sentence) => {
        setAsking(null);
        setStopError(sentence);
      }}
      // Stopped, and the title was already gone (removed from another device): as after a removal. For one episode
      // the show may still be there: the page reads it again and says the sentence.
      onGone={(d, sentence) => {
        if (!d.episode) return stopRemoved(d);
        setStopError(sentence);
        stopRemoved(d);
      }}
    />
  );
  if (!open && here.action === 'stopRemove')
    return (
      <div className="mt-8 space-y-1">
        <button className="text-muted block text-xs underline" onClick={() => (setStopError(null), setAsking(here.playing))}>
          {t('stopRemove.action')}
        </button>
        <p className="text-muted text-xs">{t('stopRemove.playingNow', { tv: isolate(here.playing.name) })}</p>
        {stopError && <p className="text-xs text-red-400">{stopError}</p>}
        <button className="text-muted block pt-2 text-xs underline" onClick={() => (setStopError(null), setOpen(true))}>
          {t('remove.button')}
        </button>
        {question}
      </div>
    );
  if (!open)
    return (
      <>
        <button className="text-muted mt-8 text-xs underline" onClick={() => setOpen(true)}>
          {t('remove.button')}
        </button>
        {stopError && <p className="mt-1 text-xs text-red-400">{stopError}</p>}
      </>
    );
  return (
    <div className="bg-panel border-line mt-8 max-w-xl space-y-2 rounded-xl border p-4 text-sm">
      <p className="font-medium">{t('remove.title', { title })}</p>
      {(['unsorted', 'keep', 'delete'] as const).map((o) => (
        <label key={o} className="flex items-start gap-2">
          <input type="radio" name="remove-files" className="mt-1" checked={files === o} onChange={() => setFiles(o)} />
          <span>
            {t(`remove.${o}`)}
            <span className="text-muted block text-xs">{t(`remove.${o}Help`)}</span>
          </span>
        </label>
      ))}
      <div className="flex gap-2 pt-1">
        <button className={`rounded-lg px-4 py-1.5 disabled:opacity-60 ${files === 'delete' ? 'bg-red-500 text-white' : 'bg-accent text-black'}`} disabled={busy} onClick={remove}>
          {t('remove.do')}
        </button>
        <button className="border-line rounded-lg border px-4 py-1.5" onClick={() => setOpen(false)}>
          {t('settings.close')}
        </button>
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {/* Shown whatever choice is picked while the sentence that offers it stands. */}
      {error && offer && (
        <button className="text-muted block text-xs underline" onClick={() => (setStopError(null), setError(null), setAsking(offer))}>
          {t('stopRemove.action')}
        </button>
      )}
      {stopError && <p className="text-xs text-red-400">{stopError}</p>}
      <RawDetails text={raw} />
      {question}
    </div>
  );
}
