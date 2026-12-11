import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, failReason, formatBytes, type Kind, type Release } from '../api.ts';
import { noRoomText } from '../roomwhy.ts';
import { isAv1, rejectionKey } from '../engineText.ts';
import Av1Note from './Av1Note.tsx';
import { groupVersions, seedersKey } from '../versiongroups.ts';

/** On-demand list of every version the indexers have, with a manual "download this". */
export default function ReleasesPanel({ kind, movieId, episodeId, onGrabbed, current }: { kind: Kind; movieId?: number; episodeId?: number; onGrabbed?: (r: Release, how: { pending: boolean }) => void; current?: string | null }) {
  const { t } = useTranslation();
  const [list, setList] = useState<Release[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [grabbed, setGrabbed] = useState<string | null>(null);
  // Picked while downloads are paused (kept, it starts when they resume), or still on its way (no answer in time).
  const [grabbedNote, setGrabbedNote] = useState('detail.grabbed');
  const [showAll, setShowAll] = useState(false);
  /** Why the search failed: shown instead of "No versions found", which would be false. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [grabError, setGrabError] = useState<{ guid: string; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setList(await api.releases({ movieId, episodeId }));
    } catch (e) {
      setLoadError(t('failure.versionsFailed', { reason: failReason(t, e) }));
    } finally {
      setLoading(false);
    }
  };

  const grab = async (r: Release) => {
    setSending(r.guid);
    setGrabError(null);
    try {
      const res = await api.grab(kind, r, { movieId, episodeId });
      setGrabbedNote(res.pending ? 'detail.grabbedPending' : res.paused ? 'detail.grabbedPaused' : 'detail.grabbed');
      setGrabbed(r.guid);
      onGrabbed?.(r, { pending: !!res.pending });
    } catch (e) {
      // Too little room on its disk for a version of the private site (stage (b)): nothing was taken, and it says where.
      const code = e instanceof Error ? e.message : '';
      setGrabError({ guid: r.guid, text: noRoomText(t, { ...(e instanceof ApiError ? e.info : {}), error: code }) ?? t('failure.notSent', { reason: failReason(t, e) }) });
    } finally {
      setSending(null);
    }
  };

  if (!list)
    return (
      <div className="space-y-2">
        {loadError && <p className="text-sm text-red-400">{loadError}</p>}
        <button className="border-line rounded-lg border px-4 py-2 text-sm disabled:opacity-50" disabled={loading} onClick={load}>
          {loading ? t('detail.loadingVersions') : loadError ? t('failure.searchAgain') : t('detail.findVersions')}
        </button>
      </div>
    );

  if (list.length === 0) return <p className="text-muted text-sm">{t('detail.noVersions')}</p>;

  // While something downloads, every other version is "rejected" only because of that: still offered.
  const onlyQueue = (r: Release) => r.rejected && r.rejections.length > 0 && r.rejections.every((x) => /queue/i.test(x));
  // One card for one version: the same one found on several sites is shown once, by the site with the most sources.
  const groups = groupVersions(list);
  const alsoOn = new Map(groups.map((g) => [g.main.guid, g.also]));
  const accepted = groups.map((g) => g.main).filter((r) => !r.rejected || onlyQueue(r));
  const rejected = groups.map((g) => g.main).filter((r) => r.rejected && !onlyQueue(r));
  const shown = showAll ? [...accepted, ...rejected] : accepted.slice(0, 10);
  const listed = accepted.length + rejected.length;

  return (
    <div className="space-y-2">
    <ul className="space-y-2">
      {shown.map((r) => {
        const isCurrent = !!current && sameRelease(r.title, current);
        // "Already in the queue" only says that something else is downloading — not a reason against this one.
        const why = r.rejections.filter((x) => !/queue/i.test(x));
        return (
          <li key={r.guid} className={`rounded-lg border p-3 text-sm ${isCurrent ? 'border-accent bg-accent/10' : 'border-line'} ${r.rejected && why.length ? 'opacity-60' : ''}`}>
            {/* Broken inside a word only where it has no other place to break (a name of dots only still fits the card). */}
            <div className="[overflow-wrap:anywhere]" dir="ltr">
              {r.title}
            </div>
            <div className="text-muted mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="bg-line rounded px-1.5 py-0.5 font-medium text-white" dir="ltr">
                {r.quality}
              </span>
              <bdi dir="ltr">{formatBytes(r.size)}</bdi>
              {r.seeders != null && (
                <span>{t(seedersKey(r.seeders), { n: r.seeders })}</span>
              )}
              <span dir="ltr">{r.indexer}</span>
            </div>
            {(alsoOn.get(r.guid)?.length ?? 0) > 0 && (
              <div className="text-muted mt-0.5 text-xs" data-also-on="">
                {t('detail.alsoOn', { sites: alsoOn.get(r.guid)!.map((n) => `\u2068${n}\u2069`).join(', ') })}
              </div>
            )}
            {why.length > 0 && (
              // In plain words (the engine's own sentence stays in the tooltip).
              <div className="mt-1 text-xs text-amber-300/80" title={why.join('\n')}>
                {t('detail.rejected')}: {[...new Set(why.map((x) => t(rejectionKey(x))))].join(' · ')}
              </div>
            )}
            {/* A quiet note, not a reason against it: Plex may have to convert it while it plays. It names a TV known not to play AV1. */}
            {isAv1(r.title) && <Av1Note />}
            {grabError?.guid === r.guid && <p className="mt-1 text-xs text-red-400">{grabError.text}</p>}
            <div className="mt-2 flex justify-end">
              {isCurrent ? (
                <span className="text-accent text-xs font-medium">⬇ {t('detail.downloadingNow')}</span>
              ) : grabbed === r.guid ? (
                <span className="text-xs text-green-400">✓ {t(grabbedNote)}</span>
              ) : (
                <button className="border-accent text-accent rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={sending !== null} onClick={() => grab(r)}>
                  {sending === r.guid ? '…' : current ? t('detail.grabInstead') : t('detail.grab')}
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
    {!showAll && listed > shown.length && (
      <button className="text-muted text-start text-sm underline" onClick={() => setShowAll(true)}>
        {t('detail.moreVersions', { n: listed - shown.length })}
      </button>
    )}
    </div>
  );
}

/** The same release (names differ in dots/spaces/case between the queue and the sites). */
export const sameRelease = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]/g, '') === b.toLowerCase().replace(/[^a-z0-9]/g, '');
