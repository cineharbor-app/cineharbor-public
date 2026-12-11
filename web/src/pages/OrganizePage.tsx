import { sendAndWait } from '../diagsend.ts';
import SuspiciousMatches from '../components/SuspiciousMatches.tsx';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, formatBytes, type OrganizeItem } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from '../components/ConfirmDialog.tsx';
import RawDetails from '../components/RawDetails.tsx';
import WaitingForViewing from '../components/WaitingForViewing.tsx';
import { waitingIdsOf } from '../viewing.ts';
import { scanRefusalKey } from '../diskguards.ts';
import { rowsSelectAllTicks } from '../organizeselect.ts';

type Tab = 'import' | 'delete' | 'keep';

/** Bring existing media into CineHarbor: scan → review (pre-selected by the rules) → apply. */
export default function OrganizePage() {
  const { t } = useTranslation();
  const { data: status, reload: reloadStatus } = usePoll(api.organizeStatus, 2000);
  const { data: roots } = usePoll(api.organizeRoots);
  const [items, setItems] = useState<OrganizeItem[] | null>(null);
  // The number of the review these rows belong to: Core refuses ticks and Apply for another one.
  const [gen, setGen] = useState<number | undefined>(undefined);
  const [chosen, setChosen] = useState<string | null>(null);
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const { data: browse } = usePoll(() => api.organizeBrowse(browsePath), undefined, [browsePath]);
  const [tab, setTab] = useState<Tab>('import');
  // Why the last action was not taken (refused, busy, no answer): said in plain words instead of nothing.
  const [failed, setFailed] = useState<{ text: string; raw: string | null } | null>(null);
  // Apply tapped while somebody watches: written down by Core, it starts by itself after the viewing.
  const [held, setHeld] = useState<string[]>([]);
  const [heldTick, setHeldTick] = useState(0);
  const phase = status?.phase ?? 'idle';
  const busy = phase === 'scanning' || phase === 'identifying' || phase === 'applying';

  // Start browsing at the library disk.
  useEffect(() => {
    if (roots?.length && browsePath === undefined) setBrowsePath(roots[0].path.split('/').slice(0, -1).join('/') || undefined);
  }, [roots]);
  const loadItems = () =>
    api.organizeItems().then((r) => {
      setItems(r.items);
      setGen(r.gen);
    });
  // Also when the review was replaced elsewhere (another device or tab) while the phase text stayed the same.
  useEffect(() => {
    if (phase === 'ready' || phase === 'done') loadItems().catch(() => {});
  }, [phase, status?.gen]);
  // A rows fetch that failed (Core restarting, no connection) is tried again with the next status answer.
  useEffect(() => {
    if ((phase === 'ready' || phase === 'done') && items === null) loadItems().catch(() => {});
  }, [status]);

  const pending = useMemo(() => (items ?? []).filter((i) => i.status === 'pending'), [items]);
  const byTab = (x: Tab) => pending.filter((i) => i.action === x);
  const selected = pending.filter((i) => i.selected);
  const sum = (list: OrganizeItem[]) => list.reduce((a, i) => a + i.size, 0);

  /** A refused action: say why; when the review changed elsewhere, show the current one. */
  const refused = (e: unknown) => {
    setFailed(failText(e));
    if (e instanceof ApiError && e.code === 'changed') loadItems().catch(() => {});
  };

  const toggle = async (list: OrganizeItem[], value: boolean) => {
    setFailed(null);
    // "Select all" on a tab of copies already in CineHarbor ticks nothing: nothing to ask Core.
    if (!list.length) return;
    try {
      await api.organizeSelect(list.map((i) => i.id), value, gen);
    } catch (e) {
      return refused(e);
    }
    setItems((cur) => cur?.map((i) => (list.some((x) => x.id === i.id) ? { ...i, selected: value } : i)) ?? null);
  };

  const failText = (e: unknown) => (!(e instanceof ApiError) ? { text: t('organize.failed.network'), raw: null } : reasonText(e.code));

  /**
   * Why an action was refused or the last run stopped: known reasons in plain words; the engines' own
   * messages (English, technical) only folded under "Details".
   */
  const reasonText = (code: string): { text: string; raw: string | null } =>
    scanRefusalKey(code) ? { text: t(scanRefusalKey(code)!), raw: null }
    : ENGINES_DOWN.test(code) ? { text: t('organize.error.engines_down'), raw: code }
    : { text: t('organize.error.other'), raw: code };
  const errorText = (code: string) => reasonText(code).text;

  /** Runs an action; a refusal or no answer is said in plain words, and the status is read again either way. */
  const attempt = async (action: () => Promise<unknown>, then?: () => void) => {
    setFailed(null);
    try {
      await action();
      then?.();
    } catch (e) {
      refused(e);
    }
    reloadStatus();
  };

  const scan = async () => {
    if (!chosen) return;
    setFailed(null);
    try {
      await api.organizeScan([chosen]);
      // Only once the new scan was taken: a refused scan leaves the list (and its errors) on the screen.
      setItems(null);
    } catch (e) {
      setFailed(failText(e));
    }
    reloadStatus();
  };

  const apply = async () => {
    const imp = selected.filter((i) => i.action === 'import');
    const del = selected.filter((i) => i.action === 'delete');
    if (!(await askConfirm(t('organize.confirm', { imp: imp.length, impSize: formatBytes(sum(imp)), del: del.length, delSize: formatBytes(sum(del)) })))) return;
    setFailed(null);
    try {
      // The rows the question counted: Core refuses if what is ticked there differs (another device).
      const held = waitingIdsOf(await api.organizeApply(gen, selected.map((i) => i.id)));
      if (held.length) (setHeld(held), setHeldTick((x) => x + 1));
    } catch (e) {
      refused(e);
    }
    reloadStatus();
  };

  return (
    <section className="max-w-5xl space-y-6">
      <SuspiciousMatches />
      <div>
        <h1 className="mb-1 text-2xl font-semibold">{t('organize.title')}</h1>
        <p className="text-muted text-sm">{t('organize.intro')}</p>
        {failed && (
          <div className="mt-2 text-sm">
            <p className="text-red-400">{failed.text}</p>
            <RawDetails text={failed.raw} />
          </div>
        )}
        <div className="mt-2 empty:hidden">
          <WaitingForViewing textKey="organize.viewingWaiting" match={(w) => w.job === 'organize'} known={held} tick={heldTick} onChange={reloadStatus} />
        </div>
        {items && items.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <SendReport />
            <a className="border-line inline-block rounded-lg border px-3 py-1 text-xs" href="/api/organize/report" download>
              {t('organize.report')}
            </a>
          </div>
        )}
      </div>

      {(phase === 'idle' || phase === 'done' || phase === 'error' || (phase === 'ready' && !pending.length)) && (
        <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
          <div className="font-medium">{t('organize.chooseFolder')}</div>
          {browse && (
            <div className="border-line rounded-lg border">
              <div className="border-line flex items-center gap-2 border-b px-3 py-2">
                {browse.parent && (
                  <button className="border-line rounded border px-2 py-0.5 text-xs" onClick={() => setBrowsePath(browse.parent!)}>
                    ↑ {t('organize.up')}
                  </button>
                )}
                <bdi dir="ltr" className="truncate text-xs">{browse.path}</bdi>
              </div>
              <ul className="max-h-72 overflow-y-auto">
                {browse.folders.length === 0 && <li className="text-muted px-3 py-2 text-xs">{t('organize.noSubfolders')}</li>}
                {browse.folders.map((f) => (
                  <li key={f.path} className={`border-line flex items-center gap-2 border-t px-3 py-1.5 ${chosen === f.path ? 'bg-accent/10' : ''}`}>
                    <input type="radio" name="org-folder" checked={chosen === f.path} onChange={() => setChosen(f.path)} />
                    <button className="flex-1 truncate text-start hover:underline" onClick={() => setBrowsePath(f.path)} title={t('organize.open')}>
                      📁 <bdi dir="ltr">{f.name}</bdi>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {chosen && (
            <p className="text-sm">
              {t('organize.selectedFolder')}: <bdi dir="ltr" className="font-medium">{chosen}</bdi>
            </p>
          )}
          {browse && !browse.sameDisk && chosen && <p className="text-xs text-amber-300">{t('organize.otherDisk')}</p>}
          <button className="bg-accent rounded-lg px-5 py-2 font-medium text-black disabled:opacity-40" disabled={!chosen} onClick={scan}>
            {t('organize.scan')}
          </button>
          {phase === 'done' && <p className="text-green-400">✓ {t('organize.finished')}</p>}
          {status?.error && (
            <div>
              <p className="text-red-400">{errorText(status.error)}</p>
              <RawDetails text={reasonText(status.error).raw} />
            </div>
          )}
        </div>
      )}

      {busy && status && (
        <div className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm">
          <div className="flex items-center gap-3">
            <span className="border-accent h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" />
            <span>{t(`organize.phase.${phase}`)}</span>
            {status.progress.total > 0 && (
              <bdi dir="ltr" className="text-muted ms-auto">
                {status.progress.done} / {status.progress.total}
              </bdi>
            )}
          </div>
          {status.progress.total > 0 && (
            <div className="bg-line h-1.5 overflow-hidden rounded">
              <div className="bg-accent h-full" style={{ width: `${(status.progress.done / status.progress.total) * 100}%` }} />
            </div>
          )}
          {status.message && (
            <p className="text-muted truncate text-xs" dir="auto">
              {/* Core's two fixed steps are said in the page's language; any other line is a file name. */}
              {CORE_STEPS[status.message] ? t(`organize.step.${CORE_STEPS[status.message]}`) : status.message}
            </p>
          )}
        </div>
      )}

      {phase === 'ready' && pending.length > 0 && (
        <>
          <div className="bg-panel border-line flex flex-wrap gap-1 rounded-xl border p-1">
            {(['import', 'delete', 'keep'] as const).map((x) => (
              <button key={x} onClick={() => setTab(x)} className={`rounded-lg px-4 py-1.5 text-sm whitespace-nowrap ${tab === x ? 'bg-accent text-black' : 'text-muted'}`}>
                {t(`organize.tab.${x}`)} <bdi dir="ltr">({byTab(x).length})</bdi>
              </button>
            ))}
          </div>

          {status?.error && (
            <div className="text-sm">
              <p className="text-red-400">{errorText(status.error)}</p>
              <RawDetails text={reasonText(status.error).raw} />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {/* At least 24rem: on a phone the buttons go below the text instead of squeezing it into a narrow column. */}
            <p className="text-muted min-w-[min(100%,24rem)] flex-1 text-sm">{t(`organize.tabHelp.${tab}`)}</p>
            {pending.some((i) => i.reason === 'unidentified' && (i.kind === 'movie' || i.kind === 'tv')) && (
              <button className="border-line rounded-lg border px-3 py-1 text-xs" onClick={() => attempt(api.organizeReidentify)}>
                {t('organize.retryIdentify')}
              </button>
            )}
            <button
              className="border-line rounded-lg border px-3 py-1 text-xs"
              onClick={() => attempt(api.organizeReset, () => setItems(null))}
            >
              {t('organize.newScan')}
            </button>
          </div>

          {tab !== 'keep' && byTab(tab).length > 0 && (
            <div className="flex gap-2 text-xs">
              <button className="border-line rounded border px-2 py-1" onClick={() => toggle(rowsSelectAllTicks(byTab(tab)), true)}>
                {t('organize.selectAll')}
              </button>
              <button className="border-line rounded border px-2 py-1" onClick={() => toggle(byTab(tab), false)}>
                {t('organize.selectNone')}
              </button>
            </div>
          )}

          <ul className="space-y-1.5">
            {byTab(tab).map((i) => (
              <li key={i.id} className="bg-panel border-line flex items-center gap-3 rounded-lg border p-2 text-sm">
                {tab !== 'keep' && <input type="checkbox" checked={i.selected} onChange={(e) => toggle([i], e.target.checked)} />}
                {i.poster ? <img src={i.poster} alt="" loading="lazy" className="h-12 w-8 shrink-0 rounded object-cover" /> : <div className="bg-line h-12 w-8 shrink-0 rounded" />}
                <div className="min-w-0 flex-1">
                  {/* Two lines rather than an ellipsis: in Hebrew an English title would lose its beginning. */}
                  {i.title && (
                    <div className="line-clamp-2 break-words">
                      <span className="font-medium">{i.title}</span>
                      {i.year ? <span className="text-muted"> ({i.year})</span> : null}
                      {i.episode ? <> <bdi dir="ltr" className="text-muted">{i.episode}</bdi></> : null}
                    </div>
                  )}
                  {/* The file name is what tells the rows apart: whole, broken anywhere, never cut.
                      dir=ltr keeps its parts in order; rtl:text-right keeps it on the poster's side in Hebrew, under the title. */}
                  <div className={`[overflow-wrap:anywhere] text-start rtl:text-right ${i.title ? 'text-muted text-xs' : ''}`} dir="ltr" title={i.path}>
                    {fileName(i.path)}
                  </div>
                  {/* Its folder inside the scanned one (every row shares that start), cut at its end. */}
                  {subFolder(i.path, status?.roots ?? []) && (
                    <div className="text-muted truncate text-start text-xs rtl:text-right" dir="ltr" title={i.path}>
                      📁 {subFolder(i.path, status?.roots ?? [])}
                    </div>
                  )}
                  {/* Under the name, not in a side column: on a phone that column left the name only a few letters. */}
                  <div className="text-muted text-xs">
                    {/* Each part isolated, so the Latin parts do not run together in Hebrew. */}
                    {[i.quality, i.imdbRating != null ? `IMDb ${i.imdbRating.toFixed(1)}` : null, formatBytes(i.size)]
                      .filter(Boolean)
                      .map((x) => (
                        <span key={x}>
                          <bdi dir="ltr">{x}</bdi> ·{' '}
                        </span>
                      ))}
                    {t(`organize.reason.${i.reason}`)}
                  </div>
                  {/* The engines' own words are folded away; only "they did not answer" is said, since trying again helps then. */}
                  {i.reason === 'unidentified' && i.error && ENGINES_DOWN.test(i.error) && <div className="text-xs text-amber-300/80">{t('organize.unidentifiedNoAnswer')}</div>}
                  {i.reason === 'unidentified' && i.error && i.error !== 'not recognised' && <RawDetails text={i.error.replace(/^Error: /, '')} />}
                </div>
              </li>
            ))}
          </ul>

          {/* Kept in sight at the bottom, above what is used there (the bar, the mini player): "Apply" is never under them. */}
          <div className="bg-bg/95 border-line sticky z-[45] flex flex-wrap items-center gap-3 border-t py-3 text-sm" style={{ bottom: 'var(--bottom-used)' }}>
            <span>
              {t('organize.summary', {
                imp: selected.filter((i) => i.action === 'import').length,
                del: selected.filter((i) => i.action === 'delete').length,
                size: formatBytes(sum(selected.filter((i) => i.action === 'delete'))),
              })}
            </span>
            <button className="bg-accent ms-auto rounded-lg px-5 py-2 font-medium text-black disabled:opacity-40" disabled={!selected.length} onClick={apply}>
              {t('organize.apply')}
            </button>
          </div>
        </>
      )}

      {(phase === 'done' || phase === 'ready') && items && items.some((i) => i.status === 'error') && (
        <div className="space-y-1.5 text-sm">
          <div className="text-red-400">{t('organize.errors')}</div>
          <ul className="space-y-1.5">
            {items.filter((i) => i.status === 'error').map((i) => {
              const code = itemErrorCode(i.error, i.kind);
              return (
                <li key={i.id} className="bg-panel border-line rounded-lg border p-2">
                  {i.title && <div className="font-medium">{i.title}</div>}
                  {/* Right-aligned in Hebrew like the title above it; dir=ltr only keeps the name's parts in order. */}
                  <div className={`[overflow-wrap:anywhere] text-start rtl:text-right ${i.title ? 'text-muted text-xs' : ''}`} dir="ltr" title={i.path}>
                    {fileName(i.path)}
                  </div>
                  <div className="text-xs text-amber-300">{t(`organize.itemError.${code}`)}</div>
                  {/* The engine's own words only folded away, for when someone needs them. */}
                  {code === 'other' && <RawDetails text={i.error} />}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

/** Sends the organize report (with the system log) for analysis, when sending is set up in Settings. */
function SendReport() {
  const { t } = useTranslation();
  const [configured, setConfigured] = useState(false);
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | 'error'>('idle');
  useEffect(() => {
    fetch('/api/diagnostics/remote').then((r) => r.json()).then((x: { configured: boolean }) => setConfigured(x.configured)).catch(() => {});
  }, []);
  if (!configured) return null;
  const send = () => void sendAndWait((s) => setState(s.state === 'sending' ? 'busy' : s.state === 'sent' ? 'sent' : s.state === 'failed' ? 'error' : 'idle'));
  return (
    <>
      <button className="bg-accent rounded-lg px-3 py-1 text-xs text-black disabled:opacity-60" disabled={state === 'busy'} onClick={send}>
        {state === 'busy' ? t('diagnostics.sending') : t('organize.sendReport')}
      </button>
      {state === 'sent' && <span className="text-xs text-green-400">✓ {t('diagnostics.sent')}</span>}
      {state === 'error' && <span className="text-xs text-red-400">{t('diagnostics.sendFailed')}</span>}
    </>
  );
}

/** Core's fixed progress lines (organizer.ts), by their words. */
const CORE_STEPS: Record<string, string> = { 'Waiting for the engines…': 'waiting', 'Renaming…': 'renaming' };

/** An engine that did not answer (refused connection, timeout, a 5xx): trying again later helps. */
const ENGINES_DOWN = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|fetch failed|socket hang up|timed? ?out|\b50[0-4]\b/i;

const fileName = (p: string) => p.split('/').pop() ?? p;

/** The folder of a file below the scanned folder ("Movies HD/2023"), or '' when it sits in the scanned folder itself. */
function subFolder(p: string, roots: string[]): string {
  const dir = p.split('/').slice(0, -1).join('/');
  const root = roots.find((r) => dir === r || dir.startsWith(`${r}/`));
  return root ? dir.slice(root.length + 1) : dir;
}

/** A failed file's reason as a known code ("copy_incomplete: /path" → copy_incomplete), else 'other'. */
function itemErrorCode(error: string | null, kind: OrganizeItem['kind']): string {
  const code = (error ?? '').split(/[: ]/)[0];
  // The library has it by now, so the copy was not moved: said of a film or of an episode.
  if (code === 'already_in_library') return kind === 'tv' ? 'already_in_library_episode' : code;
  if (['file_missing', 'library_folder', 'library_copy', 'copy_incomplete', 'source_read_only', 'not_in_library_now', 'library_not_checked'].includes(code)) return code;
  if (/EACCES|EPERM/.test(error ?? '')) return 'permission';
  if (/ENOSPC/.test(error ?? '')) return 'noSpace';
  return 'other';
}
