import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import type { DisksState } from './LibraryDisksPanel.tsx';

interface Item { title: string; bytes: number; saving: number; detail?: string }
interface Category { key: string; kind: 'lossless' | 'move' | 'replace' | 'archive' | 'info'; saving: number; items: Item[]; to?: { slug: string; name: string; roomBytes: number } }
interface Analysis {
  at: string;
  disk: { slug?: string; name: string; sizeBytes: number; usedBytes: number } | null;
  breakdown: { path: string; bytes: number }[];
  categories: Category[];
  protectedCount: number;
  notes: string[];
}
/** `disk`: which disk the running analysis is for (one at a time, whichever disk). */
interface Status { running: boolean; disk?: string; step?: string; error?: string; result: Analysis | null }

const size = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : `${(b / 1e9).toFixed(0)} GB`);
const KIND_COLOR = { lossless: 'text-green-400', move: 'text-emerald-300', replace: 'text-sky-300', archive: 'text-amber-300', info: 'text-muted' } as const;
/** A disk's or a title's own name inside a sentence: isolated, so the punctuation around it stays in place in Hebrew. */
const isolated = (name: string) => `\u2068${name}\u2069`;

/** What this viewer chose last (a convenience: the page works the same without it). */
const remembered = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const remember = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private window or storage blocked: nothing to keep, nothing lost.
  }
};

/** Analysis only: what could go so the library fits a smaller disk. Nothing is changed. */
export default function LibrarySizePanel() {
  const { t, i18n } = useTranslation();
  const arrow = i18n.dir() === 'rtl' ? '←' : '→';
  const [tick, setTick] = useState(0);
  // The library disks, to choose which one to analyse (shown with more than one), each with what is used of its size.
  const { data: disks } = usePoll(() => fetch('/api/library-disks').then((r) => r.json() as Promise<DisksState>), 60_000);
  const list = disks?.disks ?? [];
  const [chosen, setChosen] = useState<string>(() => remembered('cineharbor.shrinkDisk', 'main'));
  // A disk that left the library since: back to the main one.
  const disk = list.length && !list.some((d) => d.slug === chosen) ? 'main' : chosen;
  const { data: s } = usePoll(() => fetch(`/api/library-size?disk=${encodeURIComponent(disk)}`).then((r) => r.json() as Promise<Status>), 4_000, [tick, disk]);
  // The target is the chosen disk's own (a smaller disk is a smaller target).
  const [targets, setTargets] = useState<Record<string, number>>(() => remembered('cineharbor.shrinkTargets', {}));
  const targetTb = targets[disk] ?? 3;
  const setTargetTb = (v: number) => {
    const next = { ...targets, [disk]: v };
    setTargets(next);
    remember('cineharbor.shrinkTargets', next);
  };
  const choose = (slug: string) => {
    setChosen(slug);
    remember('cineharbor.shrinkDisk', slug);
  };
  const nameOf = (slug?: string) => list.find((d) => d.slug === slug)?.name ?? slug ?? '?';
  // Running for another disk: this one waits (one analysis at a time).
  const busyOther = !!s?.running && !!s.disk && s.disk !== disk;

  const analyze = async () => {
    await fetch('/api/library-size/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ disk }) }).catch(() => {});
    setTick((x) => x + 1);
  };

  const r = s?.result;
  const used = r?.disk?.usedBytes ?? 0;
  const target = targetTb * 1e12;
  let running = used;

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('shrink.help')}</p>
      {list.length > 1 && (
        <label className="flex flex-wrap items-center gap-2">
          <span>{t('shrink.disk')}</span>
          <select className="bg-bg border-line max-w-full min-w-0 rounded-lg border px-2 py-1" value={disk} onChange={(e) => choose(e.target.value)} data-shrink-disk>
            {list.map((d) => (
              <option key={d.slug} value={d.slug}>
                {t('shrink.diskOption', { name: d.name, used: size(Math.max(0, d.sizeBytes - d.freeBytes)), size: size(d.sizeBytes) })}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-60" disabled={!!s?.running} onClick={analyze}>
          {s?.running && !busyOther ? t(`shrink.step.${s.step ?? 'disk'}`) : r ? t('shrink.again') : t('shrink.analyze')}
        </button>
        {r && <span className="text-muted text-xs">{t('shrink.at', { at: new Date(r.at).toLocaleString(i18n.language) })}</span>}
      </div>
      {busyOther && <p className="text-xs text-sky-300">{t('shrink.busyOther', { name: isolated(nameOf(s?.disk)) })}</p>}
      {s?.error && (
        <p className="text-red-400">
          {s.error === 'library_offline'
            ? disk === 'main'
              ? t('shrink.offline')
              : t('shrink.diskOffline')
            : s.error === 'disk_not_found'
              ? t('shrink.diskNotFound')
              : // A file error: a plain sentence with the error's code only (Core never sends the path).
                s.error.startsWith('disk_unreadable: ')
                ? t('shrink.unreadable', { code: isolated(s.error.slice('disk_unreadable: '.length)) })
                : s.error}
        </p>
      )}

      {r && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span>{t('shrink.used', { name: isolated(r.disk?.name ?? nameOf(disk)), used: size(used) })}</span>
            <span>·</span>
            <label className="flex items-center gap-1">
              {t('shrink.target')}
              <input
                type="number"
                min={0.5}
                step={0.5}
                value={targetTb}
                onChange={(e) => setTargetTb(Number(e.target.value) || 0)}
                className="bg-bg border-line w-20 rounded-lg border px-2 py-0.5"
                dir="ltr"
              />
              TB
            </label>
          </div>

          <div className="space-y-1">
            {r.categories.map((c) => {
              if (c.kind !== 'info') running -= c.saving;
              const after = running;
              return (
                <details key={c.key + (c.to?.slug ?? '')} className="border-line rounded-lg border px-3 py-2">
                  <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                    <span className={KIND_COLOR[c.kind]}>{t(`shrink.kind.${c.kind}`)}</span>
                    <span>{t(`shrink.cat.${c.key}`, { n: c.items.length, ...(c.to ? { to: isolated(c.to.name), room: size(c.to.roomBytes) } : {}) })}</span>
                    <span className="ms-auto" dir="ltr">
                      {c.kind === 'info' ? size(c.items.reduce((a, i) => a + i.bytes, 0)) : `−${size(c.saving)}`}
                    </span>
                    {c.kind !== 'info' && (
                      <span className={`text-xs ${after <= target ? 'text-green-400' : 'text-muted'}`}>
                        {arrow} <bdi dir="ltr">{size(Math.max(0, after))}</bdi> {after <= target ? '✓' : ''}
                      </span>
                    )}
                  </summary>
                  <ul className="text-muted mt-2 max-h-72 space-y-0.5 overflow-auto text-xs">
                    {c.items.slice(0, 200).map((i, n) => (
                      <li key={n}>
                        <bdi>{i.title}</bdi> · {size(i.bytes)}
                        {i.saving && i.saving !== i.bytes ? ` (−${size(i.saving)})` : ''}
                        {i.detail ? <span className="opacity-70"> · <bdi>{i.detail}</bdi></span> : null}
                      </li>
                    ))}
                    {!c.items.length && <li>{t('shrink.none')}</li>}
                  </ul>
                </details>
              );
            })}
          </div>

          <p className={running <= target ? 'text-green-400' : 'text-amber-300'}>
            {running <= target ? t('shrink.fits', { target: targetTb }) : t('shrink.notFits', { target: targetTb, missing: size(running - target) })}
          </p>
          <p className="text-muted text-xs">{t('shrink.protected', { n: r.protectedCount })}</p>

          <details>
            <summary className="text-muted cursor-pointer text-xs">{t('shrink.folders')}</summary>
            <ul className="text-muted mt-1 space-y-0.5 text-xs" dir="ltr">
              {r.breakdown.slice(0, 25).map((b) => (
                <li key={b.path}>
                  {size(b.bytes)} — {b.path}
                </li>
              ))}
            </ul>
          </details>
          {r.notes.map((n) => (
            <p key={n} className="text-muted text-xs" dir="ltr">
              {n}
            </p>
          ))}
        </>
      )}
    </div>
  );
}
