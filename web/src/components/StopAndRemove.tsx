import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { overlays, type Overlay } from '../overlayback.ts';
import { lockScroll } from './Sheet.tsx';
import { removeFailText } from '../api.ts';
import { askFor, EPISODE_CHOICES, episodeOf, failText, goneAfterStop, isolate, onlyEpisodeHelp, pageOf, requestFor, type Playing } from '../stopremove.ts';

export type StopRemoveDone = { kind: 'movie' | 'tv'; id: number; episode: boolean };

/**
 * The one question of "stop and remove" (docs/STATE-MACHINES.md 2.19): for a film, stop and remove or cancel; for an
 * episode, only this episode, the whole show, or cancel. While the request is out its buttons are off and it says the
 * viewing is being stopped. It closes with the answer: `onDone` when it worked, `onFailed` with the sentence to show
 * where it was asked from (the controls, the title's page), `onGone` when the viewing was stopped and the title was
 * already gone from the library (removed meanwhile from another device). Back and Escape cancel it — but not while the request is
 * out: the question stays until the answer comes.
 */
export default function StopAndRemove({
  playing,
  onDone,
  onFailed,
  onGone,
  onCancel,
}: {
  playing: Playing;
  onDone: (d: StopRemoveDone) => void;
  onFailed: (sentence: string) => void;
  onGone: (d: StopRemoveDone, sentence: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const page = pageOf(playing.href);
  const ask = askFor(playing);
  const [busy, setBusy] = useState(false);
  // Read by the Back handler, which is made once.
  const busyRef = useRef(false);
  // One episode: its id in the library and how many episodes its file holds, from the show's page (null while read;
  // 'none' when it could not be found, or how many cannot be told).
  const [episode, setEpisode] = useState<{ id: number; n: number } | null | 'none'>(null);
  const entry = useRef<Overlay | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  // Its own Back entry: the phone's Back and Escape cancel the question, and close nothing under it. While the
  // request is out Back does nothing: the entry Back used is made again, and the question stays for its answer.
  useEffect(() => {
    const onBack = () => {
      if (entry.current === o) entry.current = null;
      if (busyRef.current) {
        o = overlays().open('stopRemove', onBack, onCancel);
        entry.current = o;
        return;
      }
      onCancel();
    };
    let o = overlays().open('stopRemove', onBack, onCancel);
    entry.current = o;
    cancelRef.current?.focus();
    // Escape does what Back does: nothing while the request is out (the handler is made once, so it reads `busyRef`).
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busyRef.current && overlays().escape(e, entry.current) && cancel();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const left = entry.current;
      entry.current = null;
      left?.close();
    };
  }, []);

  useEffect(() => {
    if (ask !== 'episode' || !page || page.season == null || page.episode == null) return;
    let gone = false;
    fetch(`/api/show/${page.id}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((show) => !gone && setEpisode(episodeOf(show, page.season!, page.episode!) ?? 'none'))
      .catch(() => !gone && setEpisode('none'));
    return () => {
      gone = true;
    };
  }, []);

  // The page behind does not scroll while the question is open: the sheets' own lock.
  const shown = !!page && !!ask;
  useEffect(() => (shown ? lockScroll() : undefined), [shown]);

  const cancel = () => {
    if (busy) return;
    onCancel();
  };

  const send = async (one: boolean) => {
    if (!page || busy) return;
    // Only this episode with no episode known sends nothing (never the whole show in its place).
    const body = requestFor(page, playing.player, one, typeof episode === 'object' && episode ? episode : null);
    if (!body) return;
    setBusy(true);
    busyRef.current = true;
    const res = await fetch('/api/library/stop-remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    const answer = ((await res?.json().catch(() => ({}))) ?? {}) as { error?: string; tv?: string; stopped?: boolean; other?: string };
    busyRef.current = false;
    setBusy(false);
    if (res?.ok) return onDone({ kind: page.kind, id: page.id, episode: one });
    const sentence = failText(t, { status: res ? res.status : null, body: answer }, playing.name, (code) => removeFailText(t, res, code), one);
    if (res && goneAfterStop(answer)) return onGone({ kind: page.kind, id: page.id, episode: one }, sentence);
    onFailed(sentence);
  };

  if (!page || !ask) return null;
  const tv = isolate(playing.name);
  const choice = 'border-line w-full rounded-xl border px-4 py-3 text-start disabled:opacity-50';
  return (
    <div data-noswipe className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" onClick={cancel}>
      <div role="alertdialog" aria-modal="true" className="bg-panel border-line w-full max-w-sm space-y-4 rounded-2xl border p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <p className="text-base leading-relaxed">{ask === 'film' ? t('stopRemove.askFilm', { tv, title: isolate(playing.title) }) : t('stopRemove.askEpisode', { tv })}</p>
        {ask === 'film' ? (
          <div className="flex flex-wrap justify-end gap-2">
            <button ref={cancelRef} className="text-muted border-line rounded-lg border px-4 py-2" disabled={busy} onClick={cancel}>
              {t('stopRemove.cancel')}
            </button>
            <button className="rounded-lg bg-red-500 px-4 py-2 font-medium text-white disabled:opacity-50" disabled={busy} onClick={() => void send(false)}>
              {t('stopRemove.yes')}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {EPISODE_CHOICES.map((c) =>
              c.one ? (
                <div key={c.key} className="space-y-1">
                  <button className={choice} disabled={busy || typeof episode !== 'object' || !episode} onClick={() => void send(c.one)}>
                    <span className="block font-medium">{t('stopRemove.onlyEpisode')}</span>
                    <span className="text-muted block text-xs">{onlyEpisodeHelp(t, typeof episode === 'object' && episode ? episode.n : 1)}</span>
                  </button>
                  {/* Not found (a special the page could not find, or its file not known): only the whole show can go. */}
                  {episode === 'none' && <p className="text-xs text-amber-300">{t('stopRemove.episodeNotFound')}</p>}
                </div>
              ) : (
                <button key={c.key} className={choice} disabled={busy} onClick={() => void send(c.one)}>
                  <span className="block font-medium text-red-400">{t('stopRemove.wholeShow')}</span>
                  <span className="text-muted block text-xs">{t('stopRemove.wholeShowHelp')}</span>
                </button>
              ),
            )}
            <button ref={cancelRef} className="text-muted w-full rounded-xl px-4 py-2" disabled={busy} onClick={cancel}>
              {t('stopRemove.cancel')}
            </button>
          </div>
        )}
        {busy && <p className="text-muted text-sm" role="status">{t('stopRemove.stopping')}</p>}
      </div>
    </div>
  );
}
