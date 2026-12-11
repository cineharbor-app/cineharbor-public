import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../api.ts';
import { seedersKey } from '../versiongroups.ts';

interface Pack {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  size: number;
  seeders: number | null;
  seasons: { from: number; to: number } | 'all';
  sd?: boolean;
}
type Mode = { kind: 'missing' } | { kind: 'all' } | { kind: 'season'; season: number };

/**
 * Packs of the whole show (several seasons) from the public sites. Take only the missing episodes out of
 * one (the usual choice), one season, or all of it. CineHarbor fetches and imports them itself.
 */
export default function SeriesPacksPanel({ seriesId, seasons }: { seriesId: number; seasons: number[] }) {
  const { t } = useTranslation();
  const [list, setList] = useState<Pack[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, string>>({});
  // The pack whose download did not start (its message goes under it), and a search that failed (not "none found").
  const [err, setErr] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [season, setSeason] = useState<Record<string, number>>({});
  /** The card whose other options (one season, the whole pack) are open. */
  const [more, setMore] = useState<string | null>(null);
  const [showSd, setShowSd] = useState(false);

  const load = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const r = await fetch(`/api/series-packs?seriesId=${seriesId}`);
      if (r.ok) setList((await r.json()) as Pack[]);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  const take = async (p: Pack, mode: Mode, label: string) => {
    setBusy(p.guid);
    setErr(null);
    try {
      const r = await fetch('/api/series-packs/take', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seriesId, release: p, mode }) });
      if (r.ok) setDone((d) => ({ ...d, [p.guid]: label }));
      else setErr(p.guid);
    } catch {
      setErr(p.guid);
    } finally {
      setBusy(null);
    }
  };

  if (!list)
    return (
      <div className="space-y-2">
        {failed && !loading && <p className="text-sm text-red-400">{t('packs.searchFailed')}</p>}
        <button className="border-line rounded-lg border px-4 py-2 text-sm disabled:opacity-50" disabled={loading} onClick={load}>
          {loading ? t('packs.loading') : failed ? t('media.retry') : t('seriesPacks.find')}
        </button>
      </div>
    );
  if (list.length === 0) return <p className="text-muted text-sm">{t('seriesPacks.none')}</p>;

  const range = (p: Pack) => (p.seasons === 'all' ? t('seriesPacks.allSeasons') : t('seriesPacks.seasons', { from: p.seasons.from, to: p.seasons.to }));
  const inPack = (p: Pack) => (p.seasons === 'all' ? seasons : seasons.filter((n) => p.seasons !== 'all' && n >= p.seasons.from && n <= p.seasons.to));

  // HD first; DVD-quality packs only on request when there is anything better.
  const hd = list.filter((p) => !p.sd);
  const sd = list.filter((p) => p.sd);
  const shown = (hd.length && !showSd ? hd : [...hd, ...sd]).slice(0, 12);

  return (
    <div className="space-y-2">
      <p className="text-muted text-xs">{t('seriesPacks.help')}</p>
      {!hd.length && <p className="text-xs text-amber-300">{t('seriesPacks.onlyDvd')}</p>}
      <ul className="space-y-2">
        {shown.map((p) => (
          <li key={p.guid} className="border-line space-y-2 rounded-lg border p-3 text-sm">
            <div className="break-all" dir="ltr">
              {p.title}
            </div>
            <div className="text-muted flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="bg-line rounded px-1.5 py-0.5 font-medium text-white">{range(p)}</span>
              {p.sd && <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-300">{t('seriesPacks.dvd')}</span>}
              <bdi dir="ltr">{formatBytes(p.size)}</bdi>
              {p.seeders != null && (
                <span>
                  {t(seedersKey(p.seeders), { n: p.seeders })}
                </span>
              )}
              <span dir="ltr">{p.indexer}</span>
            </div>
            {err === p.guid && <p className="text-xs text-red-400">{t('packs.grabFailed')}</p>}
            {done[p.guid] ? (
              <p className="text-xs text-green-400">✓ {done[p.guid]}</p>
            ) : (
              <>
                <div className="flex items-center gap-3">
                  <button className="bg-accent rounded-lg px-3 py-1 text-xs font-medium text-black disabled:opacity-50" disabled={!!busy} onClick={() => take(p, { kind: 'missing' }, t('seriesPacks.takenMissing'))}>
                    {busy === p.guid ? '…' : t('seriesPacks.missing')}
                  </button>
                  <button className="text-muted text-xs underline" onClick={() => setMore(more === p.guid ? null : p.guid)} aria-expanded={more === p.guid}>
                    {t('seriesPacks.more')} {more === p.guid ? '▴' : '▾'}
                  </button>
                </div>
                {more === p.guid && (
                  <div className="bg-bg space-y-2 rounded-lg p-2 text-xs">
                    {inPack(p).length > 0 && (
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          className="bg-panel border-line rounded-lg border px-1 py-1"
                          value={season[p.guid] ?? inPack(p)[0]}
                          onChange={(e) => setSeason((s) => ({ ...s, [p.guid]: Number(e.target.value) }))}
                          aria-label={t('seriesPacks.pickSeason')}
                        >
                          {inPack(p).map((n) => (
                            <option key={n} value={n}>
                              {t('detail.season', { n })}
                            </option>
                          ))}
                        </select>
                        <button
                          className="border-line rounded-lg border px-3 py-1 disabled:opacity-50"
                          disabled={!!busy}
                          onClick={() => {
                            const n = season[p.guid] ?? inPack(p)[0];
                            void take(p, { kind: 'season', season: n }, t('seriesPacks.takenSeason', { n }));
                          }}
                        >
                          {t('seriesPacks.onlySeason')}
                        </button>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button className="border-line rounded-lg border px-3 py-1 disabled:opacity-50" disabled={!!busy} onClick={() => take(p, { kind: 'all' }, t('seriesPacks.takenAll'))}>
                        {t('seriesPacks.all')}
                      </button>
                      <span className="text-muted">{t('seriesPacks.allHint')}</span>
                    </div>
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {hd.length > 0 && sd.length > 0 && (
        <button className="text-muted text-xs underline" onClick={() => setShowSd(!showSd)}>
          {showSd ? t('seriesPacks.hideDvd') : t('seriesPacks.showDvd', { n: sd.length })}
        </button>
      )}
    </div>
  );
}
