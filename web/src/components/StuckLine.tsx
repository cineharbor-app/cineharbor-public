import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../api.ts';
import type { StuckAnswer } from '../homereads.ts';
import { searchQuestion, stuckRows, turnsLine, type StuckRow } from '../stuckwords.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { showToast } from './Toast.tsx';

/** Whether the list is shown, remembered on this device (the owner, Nov 26: "the list of all the stuck ones can be hidden"). */
const OPEN_KEY = 'cineharbor.stuckOpen';
function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === '1';
  } catch {
    return false;
  }
}
function saveOpen(open: boolean) {
  try {
    localStorage.setItem(OPEN_KEY, open ? '1' : '0');
  } catch {
    // A browser that keeps nothing (private window): shown or hidden for this visit only.
  }
}

/** First Strong Isolate … Pop: an English title inside the Hebrew question keeps its own direction. */
const isolate = (s: string) => `⁨${s}⁩`;

/**
 * Home's card of the downloads nobody shares right now (core/src/engines/stuck.ts), under the search field and right
 * before "Downloading". One line says how many; the list under it (hidden until the owner opens it, remembered per
 * device) has a row per download with what he needs to decide: its title as its card names it, how far it got, its
 * size, how long nobody shared it, and what is going on with it (a search under way, why it gets none, when the
 * automatic one comes). A row that gets a search has its own "Look for another version", which does what the button
 * for all does for that one alone: the old one stays until its new version really downloads, a private site's one for good.
 *
 * Every number here is Core's (`count`, `searchable`, `left`, `rows`: one answer), so the line, the rows and the
 * question cannot say two different ones; the words built from them are in stuckwords.ts.
 */
export default function StuckLine({
  data,
  items,
  reload,
  paused,
  onJump,
}: {
  data: StuckAnswer | null;
  items: { hash: string | null; title: string; subtitle: string | null }[];
  reload: () => void;
  paused: boolean;
  /** Takes the owner to the download's own card in the list below. */
  onJump: (hash: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(readOpen);
  // Taps being asked or sent: "all", or a row's hash. A second tap while one is out sends nothing; the button says
  // "Starting…" only once the question is answered.
  const [busy, setBusy] = useState<Map<string, 'asking' | 'sending'>>(new Map());
  if (!data || !data.count) return null;
  const rows = stuckRows(data, items, { paused }, t);
  const turns = turnsLine(data, t);
  const toggle = () => {
    saveOpen(!open);
    setOpen(!open);
  };

  const send = async (key: string, question: string, body: object | undefined, said: (b: { queued?: number; already?: number }) => string) => {
    if (busy.has(key)) return;
    // Marked before the question: a second tap while it is asked opens no second question.
    setBusy((b) => new Map(b).set(key, 'asking'));
    try {
      if (!(await askConfirm(question))) return;
      setBusy((b) => new Map(b).set(key, 'sending'));
      const res = await fetch('/api/downloads/stuck/search', {
        method: 'POST',
        ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      }).catch(() => null);
      const b = res ? ((await res.json().catch(() => ({}))) as { queued?: number; already?: number; error?: string }) : {};
      if (res?.status === 409 && b.error === 'downloads_paused') showToast(t('stuck.paused'));
      else if (res?.status === 409 && b.error === 'not_stuck') showToast(t('stuck.notStuck'));
      else if (res?.status === 409 && b.error === 'not_searchable') showToast(t('stuck.notSearchable'));
      else if (!res?.ok) showToast(t('stuck.failed'));
      else showToast(said(b), { error: false });
    } finally {
      setBusy((b) => {
        const n = new Map(b);
        n.delete(key);
        return n;
      });
      reload();
    }
  };
  const searchAll = () => send('all', searchQuestion(data, t), undefined, (b) => (b.queued ? t('stuck.queued', { n: b.queued }) : t('stuck.nothingNew')));
  const searchOne = (r: StuckRow) =>
    send(r.hash, [t('stuck.searchOneConfirm', { title: isolate(r.episode ? `${r.title} ${r.episode}` : r.title) }), t('stuck.searchOneStays')].join('\n'), { hashes: [r.hash] }, (b) =>
      b.queued ? t('stuck.queuedOne') : t('stuck.alreadyOne'),
    );

  return (
    <div className="bg-panel border-line mb-4 rounded-xl border text-sm" data-stuck>
      <div className="flex items-center justify-between gap-3 px-3 py-2">
        <div className="min-w-0">
          <p>{t('stuck.title', { n: data.count })}</p>
          {turns && (
            <p className="text-muted text-xs" data-stuck-turns>
              {turns}
            </p>
          )}
        </div>
        <button className="text-accent shrink-0 text-xs underline-offset-2 hover:underline" aria-expanded={open} onClick={toggle} data-stuck-toggle>
          {open ? t('stuck.hide') : t('stuck.show')}
        </button>
      </div>
      {open && (
        <>
          <ul className="border-line divide-line divide-y border-t">
            {rows.map((r) => (
              <li key={r.hash} className="px-3 py-2" data-stuck-row={r.hash}>
                <div className="flex min-w-0 items-baseline gap-2">
                  {r.listed ? (
                    <button dir="auto" className="truncate text-start font-medium hover:underline" onClick={() => onJump(r.hash)}>
                      {r.title}
                    </button>
                  ) : (
                    <span dir={r.ltr ? 'ltr' : 'auto'} className={`truncate ${r.ltr ? 'text-xs' : 'font-medium'}`}>
                      {r.title}
                    </span>
                  )}
                  {r.episode && (
                    <bdi dir="auto" className="text-muted shrink-0 text-xs">
                      {r.episode}
                    </bdi>
                  )}
                </div>
                <div className="text-muted mt-0.5 flex flex-wrap gap-x-1 text-xs">
                  {[
                    r.percent != null && <bdi dir="ltr">{r.percent}%</bdi>,
                    r.size != null && <bdi dir="ltr">{formatBytes(r.size)}</bdi>,
                    <span>{r.waited}</span>,
                  ]
                    .filter(Boolean)
                    .map((x, n) => (
                      <Fragment key={n}>
                        {n > 0 && <span>·</span>}
                        <span className="whitespace-nowrap">{x}</span>
                      </Fragment>
                    ))}
                </div>
                {(r.state || r.search) && (
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    {r.state && <p className="text-xs text-sky-300" data-stuck-state>{r.state}</p>}
                    {r.search && (
                      <button className="border-accent text-accent ms-auto rounded border px-2 py-0.5 text-xs disabled:opacity-50" disabled={busy.has(r.hash)} onClick={() => searchOne(r)} data-stuck-one={r.hash}>
                        {busy.get(r.hash) === 'sending' ? t('stuck.searching') : t('stuck.searchOne')}
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
          <div className="border-line border-t px-3 py-2">
            {/* The button for all: only where it does more than a row's own button. */}
            {data.searchable > 1 && !paused && (
              <button className="bg-accent mb-2 rounded px-3 py-1 text-xs text-black disabled:opacity-50" disabled={busy.has('all')} onClick={searchAll}>
                {busy.get('all') === 'sending' ? t('stuck.searching') : t('stuck.searchAll')}
              </button>
            )}
            <p className="text-muted text-xs">{t('stuck.rule')}</p>
          </div>
        </>
      )}
    </div>
  );
}

/** The card's own line: how long nobody has shared it, and what the search for another version is doing. */
export function stuckCardLine(data: StuckAnswer | null, hash: string | null, t: (k: string, o?: Record<string, unknown>) => string, now = Date.now()): string | null {
  const r = hash ? data?.rows.find((x) => x.hash === hash.toLowerCase()) : undefined;
  if (!r) return null;
  const days = Math.floor((now - r.since) / 86_400_000);
  const base = days >= 1 ? t('stuck.noCopy', { days }) : t('stuck.noCopyToday');
  return r.job ? `${base} ${t(`stuck.job.${r.job}`)}` : base;
}
