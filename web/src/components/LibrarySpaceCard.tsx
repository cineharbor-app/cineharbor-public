import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import type { DisksState } from './LibraryDisksPanel.tsx';
import { librarySpace, spaceSize, type SpaceRow } from '../libraryspace.ts';

const BAR = { ok: 'bg-emerald-500', tight: 'bg-amber-400', full: 'bg-red-500' } as const;

/** One bar: the name (and "main") with the percent taken on one line, the bar, then taken and free in words under it. */
function Bar({ row, name, main }: { row: SpaceRow; name: string; main?: boolean }) {
  const { t } = useTranslation();
  const pct = Math.round(row.usedShare * 100);
  const iso = (b: number) => '\u2068' + spaceSize(b) + '\u2069';
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="min-w-0 truncate font-medium">
          <bdi>{name}</bdi>
          {main && <span className="text-muted ms-1.5 text-xs font-normal">{t('space.main')}</span>}
        </span>
        {row.connected && <span className="text-muted shrink-0 text-xs tabular-nums">{pct}%</span>}
      </div>
      <div className="bg-line h-2.5 overflow-hidden rounded-full" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={name}>
        {row.connected && <div className={`h-full rounded-full ${BAR[row.level]}`} style={{ width: `${Math.max(pct, 1)}%` }} />}
      </div>
      <p className="text-muted text-xs">
        {row.connected ? `${t('space.used', { used: iso(row.usedBytes), size: iso(row.sizeBytes) })} · ${t('space.free', { free: iso(row.freeBytes) })}` : t('space.notConnected')}
      </p>
    </div>
  );
}

/** Under the health card on Home: the library's room, all disks together, then each disk. */
export default function LibrarySpaceCard() {
  const { t } = useTranslation();
  // Folded at every visit (the owner's wish): one line with the whole's percent and free room; a tap opens the bars.
  const [open, setOpen] = useState(false);
  const { data } = usePoll(() => fetch('/api/library-disks').then((r) => (r.ok ? (r.json() as Promise<DisksState>) : Promise.reject(new Error(String(r.status))))), 60_000);
  const space = librarySpace(data?.disks);
  if (!space) return null;
  const pct = Math.round(space.total.usedShare * 100);
  // Folded, a disk near full must still be seen: a dot in its colour beside the summary.
  const worst = space.rows.some((r) => r.connected && r.level === 'full') ? 'full' : space.rows.some((r) => r.connected && r.level === 'tight') ? 'tight' : null;
  return (
    <section className="bg-panel border-line mb-6 rounded-xl border" data-library-space data-open={open ? '1' : '0'}>
      <button type="button" className="flex w-full items-center justify-between gap-2 p-4 text-start" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <h2 className="text-sm font-semibold">{t('space.title')}</h2>
        <span className="text-muted flex shrink-0 items-center gap-2 text-xs">
          {worst && <span data-space-warn={worst} className={`inline-block h-2 w-2 rounded-full ${BAR[worst]}`} />}
          {space.total.connected && <span data-space-summary>{t('space.summary', { pct, free: '\u2068' + spaceSize(space.total.freeBytes) + '\u2069' })}</span>}
          <span aria-hidden className={`inline-block transition-transform ${open ? 'rotate-180' : ''}`}>▾</span>
        </span>
      </button>
      {open && (
        <div className="space-y-3 px-4 pb-4">
          {/* One disk: its own name on the one bar; more: the whole, then each. */}
          <Bar row={space.total} name={space.rows.length === 1 ? space.rows[0].name : t('space.whole', { n: space.rows.filter((r) => r.connected).length })} />
          {space.rows.length > 1 && (
            <div className="border-line space-y-2.5 border-t pt-3">
              {space.rows.map((r) => (
                <Bar key={r.slug} row={r} name={r.name} main={r.main && space.rows.length > 1} />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
