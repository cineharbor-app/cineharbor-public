import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes, type Release } from '../api.ts';
import { noRoomText } from '../roomwhy.ts';
import { siteOfIndexer } from '../sites/index.ts';
import { sameRelease } from './ReleasesPanel.tsx';
import { isAv1 } from '../engineText.ts';
import Av1Note from './Av1Note.tsx';
import { seedersKey } from '../versiongroups.ts';

/**
 * Whole-season packs (they usually have many more seeders than single old episodes). From an episode:
 * "only this episode" (the pack is taken, but only that episode's file downloads) or "the whole season";
 * from the season: the whole season.
 */
export default function SeasonPacksPanel({ seriesId, season, episode, onGrabbed, current }: { seriesId: number; season: number; episode?: { id: number; number: number }; onGrabbed?: (what: 'episode' | 'season', r: Release) => void; /** The release this episode is downloading now. */ current?: string | null }) {
  const { t } = useTranslation();
  const [list, setList] = useState<Release[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState<{ guid: string; what: 'episode' | 'season' | 'missing'; paused?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Kept apart from "none found": a search that failed, and the pack whose download did not start.
  const [failed, setFailed] = useState(false);
  // `letGo`: Core refused it because the pack is being taken off the download list (409 pack_let_go), whichever button
  // was tapped: trying again fails the same way for as long as that lasts, so the panel says why and to pick another pack.
  const [grabFailed, setGrabFailed] = useState<{ guid: string; letGo?: boolean; noRoom?: string; privateSite?: boolean } | null>(null);
  // A pack of several seasons (Dec 5): the shows engine would import one season of it and may delete the rest, so it is
  // taken the whole-show way (core/src/engines/seriespacks.ts): only the missing episodes, or only this season.
  const takeWhole = async (r: Release, mode: { kind: 'missing' } | { kind: 'season'; season: number }) => {
    const what = mode.kind === 'missing' ? 'missing' : 'season';
    setBusy(r.guid + what);
    setGrabFailed(null);
    try {
      const release = { guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, title: r.title, size: r.size, seeders: r.seeders, seasons: r.multi, sd: false, downloadUrl: r.downloadUrl, magnetUrl: r.magnetUrl };
      const res = await fetch('/api/series-packs/take', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seriesId, release, mode }) });
      if (res.ok) {
        setDone({ guid: r.guid, what: mode.kind === 'missing' ? 'missing' : 'season' });
        onGrabbed?.('season', r);
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setGrabFailed({ guid: r.guid, privateSite: body.error === 'private_site', noRoom: noRoomText(t, body) ?? undefined });
      }
    } catch {
      setGrabFailed({ guid: r.guid });
    } finally {
      setBusy(null);
    }
  };

  const load = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const r = await fetch(`/api/releases/season?seriesId=${seriesId}&season=${season}`);
      if (r.ok) setList((await r.json()) as Release[]);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  const grab = async (r: Release, what: 'episode' | 'season') => {
    setBusy(r.guid + what);
    setGrabFailed(null);
    try {
      const res = await fetch('/api/releases/grab-pack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, size: r.size, title: r.title, seriesId, season, ...(what === 'episode' && episode ? { episode } : {}) }),
      });
      if (res.ok) {
        // While downloads are paused it is kept, stopped, and starts on resume: said so, not "downloading".
        const body = (await res.json().catch(() => ({}))) as { paused?: boolean };
        setDone({ guid: r.guid, what, paused: !!body.paused });
        onGrabbed?.(what, r);
      } else {
        const body = res.status === 409 ? ((await res.json().catch(() => ({}))) as { error?: string }) : {};
        setGrabFailed({ guid: r.guid, letGo: body.error === 'pack_let_go', noRoom: noRoomText(t, body) ?? undefined });
      }
    } catch {
      setGrabFailed({ guid: r.guid });
    } finally {
      setBusy(null);
    }
  };

  if (!list)
    return (
      <div className="space-y-2">
        {failed && !loading && <p className="text-sm text-red-400">{t('packs.searchFailed')}</p>}
        <button className="border-line rounded-lg border px-4 py-2 text-sm disabled:opacity-50" disabled={loading} onClick={load}>
          {loading ? t('packs.loading') : failed ? t('media.retry') : t(episode ? 'packs.findForEpisode' : 'packs.find')}
        </button>
      </div>
    );
  if (list.length === 0) return <p className="text-muted text-sm">{t('packs.none')}</p>;

  // Objections that only say "something is already downloading" or "you have some of it" do not count here.
  const why = (r: Release) => r.rejections.filter((x) => !/queue|existing file|already/i.test(x));
  const ok = list.filter((r) => why(r).length === 0);
  const other = list.filter((r) => why(r).length > 0);
  const shown = showAll ? [...ok, ...other] : ok.slice(0, 8);

  return (
    <div className="space-y-2">
      <p className="text-muted text-xs">{t(episode ? 'packs.helpEpisode' : 'packs.help', { n: episode?.number })}</p>
      <ul className="space-y-2">
        {shown.map((r) => (
          <li key={r.guid} className={`border-line rounded-lg border p-3 text-sm ${why(r).length ? 'opacity-60' : ''}`}>
            <div className="break-all" dir="ltr">
              {r.title}
            </div>
            <div className="text-muted mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="bg-line rounded px-1.5 py-0.5 font-medium text-white" dir="ltr">
                {r.quality}
              </span>
              <bdi dir="ltr">{formatBytes(r.size)}</bdi>
              {r.seeders != null && (
                <span>
                  {t(seedersKey(r.seeders), { n: r.seeders })}
                </span>
              )}
              <span dir="ltr">{r.indexer}</span>
            </div>
            {why(r).length > 0 && (
              <div className="mt-1 text-xs text-amber-300/80" dir="ltr">
                {t('detail.rejected')}: {why(r).join(' · ')}
              </div>
            )}
            {/* A quiet note, not a reason against it: Plex may have to convert it while it plays. It names a TV known not to play AV1. */}
            {isAv1(r.title) && <Av1Note />}
            {/* A private site's pack with "only this episode": what that costs on the site (no seeding hours count for it). */}
            {episode && done?.guid !== r.guid && siteOfIndexer(r.indexer) && <p className="mt-2 text-xs text-amber-300/90">{t(siteOfIndexer(r.indexer)!.keys.partCost)}</p>}
            {r.multi && <p data-multi-season className="text-accent mt-1 text-xs">{r.multi === 'all' ? t('packs.multiAll') : t('packs.multiSeasons', { from: r.multi.from, to: r.multi.to })}</p>}
            {grabFailed?.guid === r.guid && <p className="mt-2 text-xs text-red-400">{grabFailed.privateSite ? t('packs.multiPrivate') : grabFailed.noRoom ? grabFailed.noRoom : t(grabFailed.letGo ? 'packs.letGo' : 'packs.grabFailed')}</p>}
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              {done?.guid === r.guid ? (
                <span className="text-xs text-green-400">✓ {t(done.paused ? 'detail.grabbedPaused' : done.what === 'missing' ? 'seriesPacks.takenMissing' : done.what === 'episode' ? 'packs.takenEpisode' : r.multi ? 'seriesPacks.takenSeason' : 'packs.takenSeason', { n: season })}</span>
              ) : r.multi ? (
                <>
                  <button className="bg-accent rounded-lg px-3 py-1 text-xs font-medium text-black disabled:opacity-50" disabled={!!busy} onClick={() => takeWhole(r, { kind: 'missing' })}>
                    {busy === r.guid + 'missing' ? '…' : t('seriesPacks.missing')}
                  </button>
                  <button className="border-accent text-accent rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={!!busy} onClick={() => takeWhole(r, { kind: 'season', season })}>
                    {busy === r.guid + 'season' ? '…' : t('packs.onlyThisSeason', { n: season })}
                  </button>
                </>
              ) : (
                <>
                  {episode && current && sameRelease(r.title, current) ? (
                    // This episode already comes from this very pack: taking it again would change nothing.
                    <span className="text-accent self-center text-xs font-medium">⬇ {t('detail.downloadingNow')}</span>
                  ) : episode && (
                    <button className="bg-accent rounded-lg px-3 py-1 text-xs font-medium text-black disabled:opacity-50" disabled={!!busy} onClick={() => grab(r, 'episode')}>
                      {busy === r.guid + 'episode' ? '…' : t('packs.onlyEpisode', { n: episode.number })}
                    </button>
                  )}
                  <button className="border-accent text-accent rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={!!busy} onClick={() => grab(r, 'season')}>
                    {busy === r.guid + 'season' ? '…' : t('packs.wholeSeason')}
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
      {!showAll && list.length > shown.length && (
        <button className="text-muted text-start text-sm underline" onClick={() => setShowAll(true)}>
          {t('detail.moreVersions', { n: list.length - shown.length })}
        </button>
      )}
    </div>
  );
}
