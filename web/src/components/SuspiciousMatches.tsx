import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import RawDetails from './RawDetails.tsx';
import { removeFailText, removeFailDetail } from '../api.ts';

interface Row { id: number; kind: 'movie' | 'tv'; path: string; title: string; year: number | null; episode: string | null; score: number; libraryId: number | null }
type Choice = 'fileUnsorted' | 'fileDelete' | 'titleUnsorted' | 'titleKeep' | 'titleDelete';

/** Imports whose file name hardly fits the title they got: remove (this file or the whole title, keeping or deleting the files), or mark it right. */
export default function SuspiciousMatches() {
  const { t } = useTranslation();
  const { data, reload } = usePoll(() => fetch('/api/organize/suspicious').then((r) => r.json() as Promise<Row[]>), 0);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [choice, setChoice] = useState<Choice>('fileUnsorted');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [raw, setRaw] = useState<string | null>(null);
  // (A failed removal can take the last row away: what went wrong stays on the screen all the same.)
  if (!data?.length && !err) return null;
  const rows = data ?? [];

  const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const ok = async (id: number) => {
    await post('/api/organize/suspicious/ok', { id });
    reload();
  };
  const remove = async (r: Row) => {
    const name = r.path.split('/').pop();
    if ((choice === 'fileDelete' || choice === 'titleDelete') && !(await askConfirm(t('suspicious.confirmDelete', { what: choice === 'fileDelete' ? name : r.title }), { danger: true }))) return;
    setBusy(true);
    setErr(null);
    setRaw(null);
    const res = choice.startsWith('file')
      ? await post('/api/organize/suspicious/wrong', { id: r.id, action: choice === 'fileDelete' ? 'delete' : 'unsorted' })
      : await post('/api/library/remove', { kind: r.kind, id: r.libraryId, files: choice === 'titleUnsorted' ? 'unsorted' : choice === 'titleDelete' ? 'delete' : 'keep' });
    // No answer at all (no connection, Core restarting): it may or may not have been done, so say so and
    // show the list as it is now rather than leave the box armed for a second removal.
    const body = (res ? await res.json().catch(() => ({})) : {}) as { error?: string; folder?: string; tv?: string };
    setBusy(false);
    if (!res) {
      // No answer at all (the connection dropped): it may or may not have been done; the list is read again.
      setErr(t('suspicious.noAnswer'));
      setRaw(null);
      setEditing(null);
    } else if (!res.ok) {
      const known =
        body.error === 'followed' ? t('suspicious.followed') : body.error === 'file_replaced' ? t('suspicious.fileReplaced') : body.error === 'already_done' ? t('suspicious.alreadyDone') : null;
      // Otherwise a plain sentence, the same as on the title's own page; the raw words only under "Details".
      setErr(known ?? removeFailText(t, res, body.error ?? '', body));
      // Under "Details": the folder of files that could not be moved, never a bare code that already has its sentence.
      setRaw(known ? null : removeFailDetail(body));
    } else setEditing(null);
    reload();
  };

  const options = (r: Row): Choice[] => (r.libraryId != null ? ['fileUnsorted', 'fileDelete', 'titleUnsorted', 'titleKeep', 'titleDelete'] : ['fileUnsorted', 'fileDelete']);
  return (
    <div className="bg-panel space-y-2 rounded-xl border border-amber-300/40 p-4 text-sm">
      <button className="font-medium text-amber-300" onClick={() => setOpen(!open)}>
        {open ? '▾' : <bdi dir="ltr" className="inline-block rtl:rotate-180">▸</bdi>} {t('suspicious.title', { n: rows.length })}
      </button>
      {open && (
        <>
          <p className="text-muted text-xs">{t('suspicious.help')}</p>
          <ul className="space-y-2">
            {rows.map((r) => (
              <li key={r.id} className="border-line border-t pt-2">
                <div className="text-muted truncate text-xs" dir="ltr" title={r.path}>{r.path.split('/').slice(-2).join('/')}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    <bdi dir="ltr" className="inline-block rtl:rotate-180">→</bdi> <b>{r.title}</b>
                    {r.year ? ` (${r.year})` : ''}
                    {r.episode ? ` · ${r.episode}` : ''}
                  </span>
                  {r.libraryId != null && (
                    <Link className="text-accent text-xs underline" to={`/${r.kind === 'movie' ? 'movies' : 'tv'}/${r.libraryId}`}>
                      {t('suspicious.open')}
                    </Link>
                  )}
                  <button
                    className="rounded border border-red-400/60 px-2 py-0.5 text-xs text-red-300"
                    onClick={() => {
                      setEditing(editing === r.id ? null : r.id);
                      setChoice('fileUnsorted');
                    }}
                  >
                    {t('suspicious.remove')}
                  </button>
                  <button className="text-muted text-xs underline" onClick={() => ok(r.id)}>
                    {t('suspicious.ok')}
                  </button>
                </div>
                {editing === r.id && (
                  <div className="border-line mt-2 space-y-1 rounded-lg border p-3 text-xs">
                    {options(r).map((o) => (
                      <label key={o} className="flex items-start gap-2">
                        <input type="radio" name={`rm-${r.id}`} className="mt-0.5" checked={choice === o} onChange={() => setChoice(o)} />
                        <span>{t(`suspicious.choice.${o}`, { title: r.title })}</span>
                      </label>
                    ))}
                    <div className="flex gap-2 pt-1">
                      <button className={`rounded px-3 py-1 disabled:opacity-50 ${choice.endsWith('Delete') ? 'bg-red-500 text-white' : 'bg-accent text-black'}`} disabled={busy} onClick={() => remove(r)}>
                        {t('remove.do')}
                      </button>
                      <button className="border-line rounded border px-3 py-1" onClick={() => setEditing(null)}>
                        {t('settings.close')}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {err && <p className="text-xs text-red-400">{err}</p>}
          {err && <RawDetails text={raw} />}
          {/* With no row left there is no button that would clear the message: it gets its own. */}
          {err && !rows.length && (
            <button className="border-line rounded border px-3 py-1 text-xs" onClick={() => (setErr(null), setRaw(null))}>
              {t('settings.close')}
            </button>
          )}
        </>
      )}
    </div>
  );
}
