import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api, formatBytes, type ImportProposal, type Kind } from '../api.ts';
import { episodeLabel, firstPicks, importPlan } from '../manualimport.ts';
import Sheet, { useSheetClose } from './Sheet.tsx';
import { showToast } from './Toast.tsx';
import { ownFailureKey } from '../failwords.ts';

/** Core's refusal of a confirm, in words (routes/manualimport.ts). */
const refusalKey = (code: string) =>
  ({ busy: 'manualImport.busy', changed: 'manualImport.changed', unknown: 'manualImport.unknown', refused: 'manualImport.refusedAll', no_title: 'manualImport.noTitle', no_files: 'manualImport.noFiles' })[code] ?? 'manualImport.refusedAll';

/**
 * "Add to the library" on a Home card that needs the owner's decision: a sheet with the engine's match per file, a pick
 * for a file that is unclear, and one OK. Nothing is sent before the OK; the sheet's button waits while it is sent.
 */
export default function AddToLibrary({ kind, hash, name, onDone }: { kind: Kind; hash: string; name: string; onDone: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(0);
  return (
    <>
      <button data-add-library className="bg-accent mt-2 rounded px-2 py-0.5 text-xs text-black" onClick={() => setOpen((n) => n + 1)}>
        {t('manualImport.button')}
      </button>
      {open > 0 && <ImportSheet key={open} kind={kind} hash={hash} name={name} onClose={() => setOpen(0)} onDone={onDone} />}
    </>
  );
}

function ImportSheet({ kind, hash, name, onClose, onDone }: { kind: Kind; hash: string; name: string; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [p, setP] = useState<ImportProposal | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.importProposal(kind, hash).then(
      (a) => live && (a.ok ? setP(a.proposal) : setNote(t(a.why === 'gone' ? 'manualImport.gone' : a.why === 'no_title' ? 'manualImport.noTitle' : a.why === 'no_files' ? 'manualImport.noFiles' : 'manualImport.unknown'))),
      () => live && setNote(t('manualImport.unknown')),
    );
    return () => void (live = false);
  }, [kind, hash, t]);
  return (
    <Sheet id="add-library" title={t('manualImport.title', { name })} note={note} onClose={onClose}>
      {!p && !note && <li className="text-muted px-4 py-3 text-sm">{t('manualImport.loading')}</li>}
      {p && <Lines p={p} onDone={onDone} />}
    </Sheet>
  );
}

function Lines({ p, onDone }: { p: ImportProposal; onDone: () => void }) {
  const { t } = useTranslation();
  const close = useSheetClose();
  const [picks, setPicks] = useState(() => firstPicks(p));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const plan = importPlan(p, picks);
  // Each pick: one episode, or the engine's own multi-episode match as one line.
  const multi = p.files.flatMap((f) => (f.episodes.length > 1 ? [f.episodes] : []));
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const a = await api.importConfirm(p.kind, p.hash, plan.files);
      showToast(t(a.gone ? 'manualImport.gone' : a.already ? 'manualImport.already' : 'manualImport.sent'), { error: false });
      close();
      onDone();
    } catch (err) {
      // CineHarbor's own failure, or no answer at all, is not "the engine refused".
      setError(t(ownFailureKey(err instanceof ApiError ? err.status : null) ?? refusalKey((err as ApiError).code)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="space-y-3 px-4 py-3 text-sm">
      {/* Nothing to add: the library already has these episodes. What to do with the download, first, and no OK that adds nothing. */}
      {p.inLibrary ? (
        <p data-import-in-library className="text-amber-300">{t('manualImport.inLibrary')}</p>
      ) : (
        <p className="text-muted">{t(p.kind === 'movie' ? 'manualImport.introMovie' : 'manualImport.intro')}</p>
      )}
      <ul className="space-y-2">
        {p.files.map((f) => (
          <li key={f.path} className="border-line rounded-lg border p-2" data-import-file>
            <div dir="ltr" className="text-start text-xs break-all">{f.name}</div>
            {f.size != null && <div className="text-muted text-xs"><bdi dir="ltr">{formatBytes(f.size)}</bdi></div>}
            {f.refused ? (
              <div className="text-muted mt-1 text-xs">
                {t(f.refused === 'extra' ? 'manualImport.extra' : 'manualImport.refused')}
                {f.refused !== 'extra' && <div dir="ltr" className="text-start">{f.refused}</div>}
              </div>
            ) : p.kind === 'movie' ? (
              <div className="mt-1 font-medium" dir="auto">→ {f.movie?.title ?? p.title}</div>
            ) : (
              <select
                aria-label={f.name}
                className="bg-bg border-line mt-1 w-full rounded border px-2 py-1.5"
                value={picks[f.path] ?? ''}
                onChange={(e) => setPicks({ ...picks, [f.path]: e.target.value })}
              >
                <option value="" disabled>{t('manualImport.pick')}</option>
                {multi.map((eps) => (
                  <option key={eps.map((e) => e.id).join(',')} value={eps.map((e) => e.id).join(',')}>{episodeLabel(eps)}</option>
                ))}
                {p.choices.map((c) => (
                  <option key={c.id} value={String(c.id)}>{[episodeLabel([c]), c.title].filter(Boolean).join(' · ')}</option>
                ))}
                <option value="skip">{t('manualImport.skip')}</option>
              </select>
            )}
          </li>
        ))}
      </ul>
      {plan.twice && <p className="text-amber-300">{t('manualImport.episodeTwice')}</p>}
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {!p.inLibrary && <p className="text-muted text-xs">{t('manualImport.count', { n: plan.files.length })}</p>}
      {!p.inLibrary && <button data-import-confirm className="bg-accent w-full rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={!plan.ready || busy} onClick={() => void send()}>
        {busy ? '…' : t('manualImport.confirm')}
      </button>}
    </li>
  );
}
