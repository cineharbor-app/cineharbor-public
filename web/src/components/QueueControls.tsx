import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api, type Kind } from '../api.ts';
import { answerSaid, cardButtons, hnrWords, moveReadAgainMs, packBringOffered, removeAsk, type CardItem } from '../homecard.ts';
import { pausedRefusalKey } from '../paused.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { showToast } from './Toast.tsx';

/** What a download needs to be moved, replaced or cancelled (a Home card, or an episode on its show's page). */
export interface QueueItemRef {
  kind: Kind;
  queueId: number;
  libraryId: number | null;
  episodeId: number | null;
  episodeIds?: number[];
  hash: string | null;
  position?: number | null;
  /** Named in the hit-and-run question: it can come up seconds later, next to another card. */
  title: string;
  subtitle?: string | null;
  /** Core has something to search for in its place (a movie, an episode): "Look for another version" is offered. */
  searchable: boolean;
  /** The engine grabbed it itself from a site it names: its question says this version is not picked again. */
  grabbed: boolean;
  /** What Home says of it: a private site's download that still owes its seeding offers neither Cancel nor another version. */
  verdict?: CardItem['verdict'];
}

/** "Show · S01E02" for a question about one download, kept in its own direction inside Hebrew. */
export const downloadName = (i: { title: string; subtitle?: string | null }) => `\u2068${[i.title, i.subtitle].filter(Boolean).join(' · ')}\u2069`;

/**
 * The hit-and-run question for one download, from Core's answer (homecard.ts `hnrWords`): until ratio 1:1 for one
 * downloaded in part, else how long it still shares, until when.
 */
export const hnrQuestion = (t: ReturnType<typeof useTranslation>['t'], name: string, info: unknown, lang: string) => hnrWords(t, name, info, lang, new Date());

/** Move in the queue, find another version, or cancel — the private site hit-and-run rules respected. */
/** `moves`: Home's rule for the four arrows (homecard.ts `cardButtons`: a place in line, and qBittorrent's list read). */
/** `reread`: what the second read after a move calls (only a read; without it, `onChange`): a page whose `onChange` also closes a panel gives it. */
export default function QueueControls({ item, onChange, reread, compact, moves }: { item: QueueItemRef; onChange: () => void; reread?: () => void; compact?: boolean; moves?: boolean }) {
  const { t, i18n } = useTranslation();
  // While an action runs its buttons wait, so a second tap does not send it twice.
  const [busy, setBusy] = useState(false);
  const move = async (where: 'top' | 'up' | 'down' | 'bottom') => {
    if (!item.hash) return;
    setBusy(true);
    const answer = await api.moveInQueue(item.hash, where).catch(() => (showToast(t('actionFailed.move')), null));
    setBusy(false);
    onChange();
    // The list can show the old place for a moment after a move: read once more when Core did not see it.
    const again = moveReadAgainMs(answer);
    if (again != null) setTimeout(reread ?? onChange, again);
  };
  const offered = cardButtons({ queueId: item.queueId, position: item.position ?? null, searchable: item.searchable, hash: item.hash, verdict: item.verdict }, { torrents: true });
  // What a cancel really does (routes/library.ts: the engine deletes the torrent with its files), or what "another
  // version" does to this one (blocklisted when the engine grabbed it), naming the download (homecard.ts `removeAsk`).
  const ask = (blocklist: boolean) => {
    const q = removeAsk(item, blocklist);
    return askConfirm(t(q.key, { title: downloadName(item) }), { danger: true, yes: t(q.yes), no: t(q.no) });
  };
  // Core's answer in words when it is more than "done": gone already (no failure), or no search started.
  const say = (a: Parameters<typeof answerSaid>[0], blocklist: boolean) => {
    const w = answerSaid(a, blocklist);
    if (w) showToast(t(w.key), { error: w.error });
  };
  const remove = async (blocklist: boolean) => {
    if (!(await ask(blocklist))) return;
    const failed = t(blocklist ? 'actionFailed.replace' : 'actionFailed.cancel');
    setBusy(true);
    try {
      say(await api.removeFromQueue(item, blocklist), blocklist);
    } catch (err) {
      // From a private site, and still owing its sharing: removing it now breaks the site's rules. Ask again, explicitly.
      if (!(err instanceof ApiError && err.code === 'hnr_risk')) showToast(err instanceof ApiError && err.code === 'queue_unavailable' ? t('actionFailed.notChecked') : err instanceof ApiError && err.code === 'downloads_paused' ? t(await pausedRefusalKey('actionFailed.pausedReplace')) : failed);
      else if (await askConfirm(hnrQuestion(t, downloadName(item), err.info, i18n.language), { danger: true })) await api.removeFromQueue(item, blocklist, true).then((a) => say(a, blocklist), () => showToast(failed));
    }
    setBusy(false);
    onChange();
  };
  // "Remove from the list": only the engine's record goes; the download stays and goes on sharing. Nothing is deleted,
  // so nothing is asked first.
  const listOnly = async () => {
    setBusy(true);
    try {
      const a = await api.removeFromList(item);
      showToast(t(a.gone ? 'queue.gone' : 'queue.listOnlyDone'), { error: false });
    } catch (err) {
      showToast(t(err instanceof ApiError && err.code === 'queue_unavailable' ? 'actionFailed.notChecked' : err instanceof ApiError && err.code === 'not_private' ? 'queue.listOnlyNotPrivate' : err instanceof ApiError && err.code === 'not_in_library' ? 'queue.listOnlyNotAllIn' : 'actionFailed.listOnly'), { error: true });
    }
    setBusy(false);
    onChange();
  };
  // A whole-show pack (not in Sonarr's queue): cancelled by its torrent.
  const cancelPack = async (hash: string) => {
    if (!(await ask(false))) return;
    setBusy(true);
    const failedWords = (err: unknown) => t(err instanceof ApiError && err.status === 503 ? 'actionFailed.notChecked' : 'actionFailed.cancel');
    try {
      say(await api.cancelSeriesPack(hash, false), false);
    } catch (err) {
      // From a private site, and still owing its sharing: deleting it now breaks the site's rules. Ask again, explicitly.
      if (!(err instanceof ApiError && err.code === 'hnr_risk')) showToast(failedWords(err));
      else if (await askConfirm(hnrQuestion(t, downloadName(item), err.info, i18n.language), { danger: true })) await api.cancelSeriesPack(hash, true).then((a) => say(a, false), (e) => showToast(failedWords(e)));
    }
    setBusy(false);
    onChange();
  };
  // A kept pack whose named episodes are still out: its bring from the download again (homecard.ts `packBringOffered`).
  const bringPack = async (hash: string) => {
    setBusy(true);
    try {
      const a = await api.bringPack(hash);
      showToast(t(a.already ? 'queue.bringPackAlready' : 'queue.bringPackStarted'), { error: false });
    } catch (err) {
      showToast(t(err instanceof ApiError && err.code === 'busy' ? 'bring.busy' : err instanceof ApiError && err.code === 'none' ? 'queue.bringPackNone' : err instanceof ApiError && err.code === 'gone' ? 'queue.gone' : 'actionFailed.bringPack'), { error: true });
    }
    setBusy(false);
    onChange();
  };
  const btn = 'border-line hover:border-muted rounded border px-2 py-0.5 text-xs disabled:opacity-50';
  return (
    <div className="mt-2 flex flex-wrap gap-1">
      {compact && item.hash && (
        <button disabled={busy} className={btn} title={t('queue.top')} onClick={() => move('top')}>
          ⏫ {t('queue.top')}
        </button>
      )}
      {!compact && (moves ?? item.position != null) && (
        <>
          <button disabled={busy} className={btn} title={t('queue.top')} onClick={() => move('top')}>⏫</button>
          <button disabled={busy} className={btn} title={t('queue.up')} onClick={() => move('up')}>▲</button>
          <button disabled={busy} className={btn} title={t('queue.down')} onClick={() => move('down')}>▼</button>
          <button disabled={busy} className={btn} title={t('queue.bottom')} onClick={() => move('bottom')}>⏬</button>
        </>
      )}
      {offered.via === 'queue' ? (
        <>
          {/* Their own row, kept together: on a phone one of them used to wrap alone, out of line. */}
          <div className="flex basis-full flex-wrap gap-1">
            {offered.list && <button data-list-only disabled={busy} className="bg-accent rounded px-2 py-0.5 text-xs text-black disabled:opacity-50" onClick={() => void listOnly()}>{t('queue.listOnly')}</button>}
            {offered.cancel && <button disabled={busy} className={`${btn} text-red-300`} onClick={() => remove(false)}>{t('queue.cancel')}</button>}
            {offered.replace && <button disabled={busy} className={btn} onClick={() => remove(true)}>{t('queue.replace')}</button>}
          </div>
        </>
      ) : (
        // A whole-show pack (not in Sonarr's queue): cancelling it, by its torrent (a job with none yet: nothing), and
        // bringing from it the episodes its import left out.
        <>
          {packBringOffered(item) && (
            <button data-bring-pack disabled={busy} className={btn} onClick={() => bringPack(item.hash!)}>
              {t('queue.bringPack')}
            </button>
          )}
          {offered.cancel && item.hash && (
            <button disabled={busy} className={`${btn} text-red-300`} onClick={() => cancelPack(item.hash!)}>
              {t('queue.cancel')}
            </button>
          )}
        </>
      )}
    </div>
  );
}

