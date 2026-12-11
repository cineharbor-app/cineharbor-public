import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet, { useSheetClose } from './Sheet.tsx';
import { isolate } from '../diskguards.ts';
import { nameRule, refusalText, type RenameView } from '../diskrename.ts';

/**
 * "Change the disk's name" (the owner, Nov 25): what will happen, said before the tap, and the new name. Core checks
 * the name again and decides; a refusal is said here in plain words and the sheet stays open. A change that began
 * closes the sheet: the disk's row says how far it is from then on.
 */
export default function DiskRenameSheet({ slug, uuid, name, onClose, onStarted }: { slug: string; uuid: string; name: string; onClose: () => void; onStarted: () => void }) {
  const { t } = useTranslation();
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // Shown only once something was typed: an empty field is not an error yet.
  const rule = to ? nameRule(to) : null;
  return (
    <Sheet id="disk-rename" title={t('libraryDisks.rename.title')} onClose={onClose}>
      <li className="space-y-3 px-4 py-3 text-sm" data-rename-sheet>
        <p>{t('libraryDisks.rename.now', { name: isolate(name) })}</p>
        <Form slug={slug} uuid={uuid} to={to} setTo={(v) => (setTo(v), setRefused(null))} busy={busy} setBusy={setBusy} rule={rule} refused={refused} setRefused={setRefused} onStarted={onStarted} />
      </li>
    </Sheet>
  );
}

function Form({ slug, uuid, to, setTo, busy, setBusy, rule, refused, setRefused, onStarted }: { slug: string; uuid: string; to: string; setTo: (v: string) => void; busy: boolean; setBusy: (b: boolean) => void; rule: string | null; refused: string | null; setRefused: (s: string | null) => void; onStarted: () => void }) {
  const { t, i18n } = useTranslation();
  const close = useSheetClose();
  const sent = useRef(false);
  const time = (ms: number) => new Date(ms).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
  const go = async () => {
    // One tap sends once (a double tap, or Enter held, sends nothing more).
    if (busy || sent.current) return;
    sent.current = true;
    setBusy(true);
    setRefused(null);
    const res = await fetch('/api/library-disks/name', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, to: to.normalize('NFC'), uuid }) }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { ok?: boolean; error?: string; rename?: RenameView } | null;
    setBusy(false);
    sent.current = false;
    if (res?.ok && body?.ok) {
      onStarted();
      close();
      return;
    }
    setRefused(refusalText(t, body?.error ?? 'not_answered', body?.rename, time));
  };
  const field = 'bg-bg border-line w-full rounded-lg border px-3 py-2';
  return (
    <>
      <label className="block space-y-1">
        <span className="text-muted text-xs">{t('libraryDisks.rename.newName')}</span>
        <input
          className={field}
          dir="auto"
          value={to}
          maxLength={60}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          data-rename-name
          onChange={(e) => setTo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !rule && to) void go();
          }}
        />
        <span className="text-muted block text-xs">{t('libraryDisks.rename.rules')}</span>
      </label>
      {rule && rule !== 'name_empty' && (
        <p className="text-amber-300" data-rename-rule={rule}>
          {refusalText(t, rule)}
        </p>
      )}
      <div className="space-y-1">
        <p className="font-medium">{t('libraryDisks.rename.whatHappens')}</p>
        <ul className="text-muted list-disc space-y-1 ps-5">
          <li>{t('libraryDisks.rename.downloadsStop')}</li>
          <li>{t('libraryDisks.rename.everyPlace')}</li>
          <li>{t('libraryDisks.rename.plexWait')}</li>
          <li>{t('libraryDisks.rename.nothingMoved')}</li>
          <li>{t('libraryDisks.rename.wayBack')}</li>
          <li>{t('libraryDisks.rename.otherApps')}</li>
        </ul>
      </div>
      {refused && (
        <p className="text-amber-300" data-rename-refused>
          {refused}
        </p>
      )}
      {busy && <p className="text-muted">⏳ {t('libraryDisks.rename.sending')}</p>}
      <div className="flex flex-wrap gap-2">
        <button className="bg-accent rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={busy || !to || !!rule} data-rename-go onClick={() => void go()}>
          {t('libraryDisks.rename.go')}
        </button>
        <button className="border-line rounded-lg border px-4 py-2" onClick={close}>
          {t('libraryDisks.rename.cancel')}
        </button>
      </div>
    </>
  );
}
