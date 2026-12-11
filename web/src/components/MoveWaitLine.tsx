import { useState } from 'react';
import { useTranslation } from 'react-i18next';

/** A TV's or a disk's own name inside a sentence: isolated, so the punctuation around it stays in place in Hebrew. */
export const isolated = (name: string) => `⁨${name}⁩`;

/** A move that waits for its title's viewing, as Core gives it (`waiting` of the item, or of the disks' list). */
export type MoveWaitView = { id: string; tv: string | null; unknown?: boolean; starting?: boolean };

/**
 * One move that waits until the viewing of its title ends (Core: LibraryDisks, docs/STATE-MACHINES.md 6.3 and 12.17):
 * where it plays, that it moves by itself 2 minutes after, and "Cancel". No "start anyway": a title is never moved
 * from under a TV. `head`: what the move is, for a list of several (the Library disks card).
 */
export default function MoveWaitLine({ wait, head, onDone }: { wait: MoveWaitView; head?: string; onDone: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const cancel = async () => {
    setBusy(true);
    setNote(null);
    const res = await fetch('/api/library-disks/move-wait/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: wait.id }) }).catch(() => null);
    const body = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
    setBusy(false);
    // Gone already (it started, or another device cancelled it), or no answer from home: said under the line.
    if (!res?.ok) setNote(body?.error === 'not_waiting' ? t('placement.waitGoneNow') : t('placement.waitNoAnswer'));
    onDone();
  };
  const said = wait.starting ? t('placement.waitStarting') : wait.tv ? t('placement.waits', { tv: isolated(wait.tv) }) : t('placement.waitsUnknown');
  return (
    <div className="rounded-lg border border-sky-500/40 p-3 text-sm" data-move-wait={wait.id}>
      {head && <p className="text-muted text-xs">{head}</p>}
      <p className="text-sky-300">⏳ {said}</p>
      {!wait.starting && <p className="text-muted text-xs">{t('placement.waitsAfter')}</p>}
      {!wait.starting && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button className="text-muted rounded-lg px-3 py-1 text-xs underline disabled:opacity-50" disabled={busy} onClick={() => void cancel()}>
            {t('placement.waitCancel')}
          </button>
        </div>
      )}
      {note && <p className="mt-1 text-xs text-amber-300">{note}</p>}
    </div>
  );
}
