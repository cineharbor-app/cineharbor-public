import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet, { useSheetClose } from './Sheet.tsx';
import RawDetails from './RawDetails.tsx';
import { isolate, postAnswer } from '../diskguards.ts';
import {
  confirmReady, eraseBody, formatLine, jobActive, jobView, kindAsked, kindChoices, nameOk, plexRemoveView, readJob, readLook, readPlexRemove, refusalText, sameDisk, sheetTitle, showLines, yesWords,
  type EraseForm, type EraseJob, type EraseShow, type PlexRemove, type Say,
} from '../diskerase.ts';

/**
 * The erase's record and, for whoever names a look, that look; `plex`: Core's saved "Remove it from Plex" (the run that
 * works, or how the last one ended). No answer (also an older Core, which has no such route): no job.
 */
export async function eraseStatus(look?: string): Promise<{ answered: boolean; job: EraseJob | null; look: unknown; plex: PlexRemove | null }> {
  const res = await fetch(`/api/library-disks/erase${look ? `?look=${encodeURIComponent(look)}` : ''}`).catch(() => null);
  const b = (res?.ok ? await res.json().catch(() => null) : null) as { job?: unknown; look?: unknown; plexRemove?: unknown } | null;
  return { answered: !!b, job: readJob(b?.job), look: b?.look ?? null, plex: readPlexRemove(b?.plexRemove) };
}

/**
 * The erase's card, the same in the Library disks card and in the sheet: what Core says is running or how it ended,
 * the Mac's own words under "Details", and the buttons of that end. It sends nothing by itself.
 */
export function EraseJobCard({ job, busy, onAdd, onClose }: { job: EraseJob; busy: boolean; onAdd: (add: { mount: string; uuid: string }) => void; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const v = jobView(t as Say, job, (ms) => new Date(ms).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }));
  const tone = v.tone === 'ok' ? 'text-green-400' : v.tone === 'bad' ? 'text-red-400' : v.tone === 'unknown' ? 'text-amber-300' : '';
  return (
    <div className="space-y-2" data-erase-job={job.phase}>
      {v.lines.map((line, i) => (
        <p key={i} className={tone}>
          {i === 0 && v.tone === 'wait' ? '⏳ ' : ''}
          {line}
        </p>
      ))}
      <RawDetails text={v.details} />
      {v.buttons.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {v.buttons.map((b) =>
            b === 'add' ? (
              <button key={b} className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => v.add && onAdd(v.add)}>
                {t('disks.erase.add', { to: isolate(job.newName) })}
              </button>
            ) : (
              <button key={b} className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-50" disabled={busy} onClick={onClose}>
                {t(b === 'notNow' ? 'disks.erase.notNow' : 'disks.erase.close')}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

type Stage =
  | { s: 'reading' }
  | { s: 'ready'; token: string; show: EraseShow }
  | { s: 'refused'; text: string; detail?: string; repeated: boolean; more?: string; plex?: string }
  // "Remove it from Plex": Core's saved removal as it stands (`plexRemoveView`), and the one step that goes on from it.
  | { s: 'plex'; lines: string[]; tone: 'wait' | 'bad'; next: 'again' | 'give' | 'check' | null; folder: string; give: boolean }
  | { s: 'job' };

const READ_LIMIT = 100_000;
/** How long the sheet follows a removal from Plex: Core gives it four minutes and then says how it ended. */
const PLEX_FOLLOW = 5 * 60_000;

/**
 * The sheet of "Erase and make ready for the library" for one row. It asks Core (a look, read in the background) and
 * shows what Core read; the owner types the disk's present name himself, and the red button sends the look's token
 * once. After any answer but "begun" the token is forgotten and the sheet only says what Core said: the button comes
 * back only with a new look, from the row. While an erase runs it shows that erase and asks nothing.
 */
export default function DiskEraseSheet({ diskKey, job, card, reloadJob, onChanged, onClose }: { diskKey: string; job: EraseJob | null; card: ReactNode; reloadJob: () => Promise<{ answered: boolean; job: EraseJob | null }>; onChanged: () => void; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const say = t as Say;
  const [stage, setStage] = useState<Stage>({ s: 'reading' });
  const [form, setForm] = useState<EraseForm>({ typed: '', name: '', kind: null, knows: false });
  const [busy, setBusy] = useState(false);
  const began = useRef(false);
  const live = useRef(true);
  // One answer is sent per opening of the sheet, whatever comes back: a second tap sends nothing.
  const sent = useRef(false);
  const keep = useRef<HTMLButtonElement>(null);
  // A Plex folder on this disk (not a library disk): the refusal offers "Remove it from Plex" for it (Core's `offer`).
  const plexOffer = (code: string | undefined, data: unknown) => {
    const d = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    return code === 'erase_used_by_plex' && d?.offer === 1 && typeof d.folder === 'string' ? d.folder : undefined;
  };
  const refused = (code: string | undefined, data?: unknown, repeated = false): Stage => {
    const plex = plexOffer(code, data);
    // With the button, the sentence says what it does (not "remove it in Plex yourself").
    return { s: 'refused', ...refusalText(say, code, data), ...(plex ? { text: t('disks.erase.plexOffered', { folder: isolate(plex) }) } : {}), repeated, plex };
  };
  const set = (x: Stage): void => {
    if (live.current) setStage(x);
  };

  /** The question: a look in the background, read until it is ready or refused (100 seconds at most). */
  const askCore = async (): Promise<void> => {
    // A disk is being erased already (a second tap, another device): that erase is shown, and nothing is asked.
    const now = await eraseStatus();
    if (jobActive(now.job)) return (await reloadJob(), set({ s: 'job' }));
    // A folder of this disk is still being taken out of Plex (the sheet was closed meanwhile, the other device asked,
    // Core restarted): that is said and followed, and nothing is asked.
    if (now.plex?.phase === 'working' && sameDisk(now.plex.key, diskKey)) return followPlex(now.plex);
    const asked = await postAnswer('/api/library-disks/erase/look', { key: diskKey });
    const id = typeof asked.body.look === 'string' ? asked.body.look : null;
    if (!asked.ok || !id) return set(refused(asked.ok ? 'failed' : asked.error));
    const end = Date.now() + READ_LIMIT;
    while (live.current && Date.now() < end) {
      const st = await eraseStatus(id);
      if (st.answered) {
        // Core no longer has this look: it restarted, or the question grew too old.
        const look = st.look === null ? { state: 'refused' as const, code: 'erase_question_old', data: null, repeated: false } : readLook(st.look);
        if (look?.state === 'ready') {
          setForm((f) => ({ ...f, name: look.show.proposedName ?? '' }));
          return set({ s: 'ready', token: look.token, show: look.show });
        }
        if (look?.state === 'refused') return (onChanged(), set(refused(look.code, look.data, look.repeated)));
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    set(refused('not_answered'));
  };

  useEffect(() => {
    // One look per opening (the development double run of this effect asks once too); it ends when the sheet goes.
    live.current = true;
    const stop = () => {
      live.current = false;
    };
    if (began.current) return stop;
    began.current = true;
    void askCore();
    return stop;
  }, []);

  /** Core's saved removal on the screen: its sentence(s) and the step that goes on from it. */
  const showPlex = (p: PlexRemove) => {
    const v = plexRemoveView(say, p);
    set({ s: 'plex', lines: v.lines, tone: v.tone === 'bad' ? 'bad' : 'wait', next: v.next === 'again' || v.next === 'give' || v.next === 'check' ? v.next : null, folder: p.folder, give: p.give });
    return v;
  };
  /**
   * Follows Core's saved removal until it has ended, then says how: out of Plex (the question is asked again from the
   * start, so the owner still answers it himself), or why not and what goes on from there. It reads; it sends nothing.
   */
  const followPlex = async (first: PlexRemove): Promise<void> => {
    let p = first;
    const end = Date.now() + PLEX_FOLLOW;
    while (live.current && p.phase === 'working') {
      showPlex(p);
      // No end in all that time (home did not answer): not known, said so, and the disk can be asked about again.
      if (Date.now() > end) return set({ s: 'plex', lines: [refusalText(say, 'not_answered').text], tone: 'bad', next: 'check', folder: p.folder, give: p.give });
      await new Promise((r) => setTimeout(r, 1500));
      const st = await eraseStatus();
      if (!st.answered) continue;
      // Core's record is another run now (the other device tapped again): what is true now is asked afresh.
      if (!st.plex || st.plex.id !== first.id) return askCore();
      p = st.plex;
    }
    if (!live.current) return;
    if (showPlex(p).next === 'look') return askCore();
  };

  /**
   * "Remove it from Plex": Core takes that one folder out of Plex (only one under this disk, read again by its id), and
   * erases nothing. The request is answered at once with Core's saved phase; the work goes on at home and the sheet
   * follows it (it used to wait inside the request, longer than a request lives away from home). `give`: the owner's
   * yes, for a library's only folder, to giving that library the library disk's folder first.
   */
  const plexRemove = async (folder: string, give = false) => {
    if (busy) return;
    setBusy(true);
    set({ s: 'plex', lines: [t(give ? 'disks.erase.plexGiving' : 'disks.erase.plexRemoving')], tone: 'wait', next: null, folder, give });
    const r = await postAnswer('/api/library-disks/erase/plex-remove', { key: diskKey, folder, ...(give ? { give: true } : {}) });
    setBusy(false);
    const saved = r.ok ? readPlexRemove(r.body.plexRemove) : null;
    if (saved) return followPlex(saved);
    if (r.ok || r.error !== 'not_answered') return set(refused(r.ok ? 'failed' : r.error, r.body.data));
    // No answer: whether Core took the tap is in its saved phase. Nothing is sent again.
    const st = await eraseStatus();
    if (st.plex?.phase === 'working' && sameDisk(st.plex.key, diskKey) && st.plex.folder === folder) return followPlex(st.plex);
    set({ s: 'plex', lines: [refusalText(say, 'not_answered').text], tone: 'bad', next: 'check', folder, give });
  };

  // The safe button holds the focus once the question is on the screen.
  useEffect(() => {
    if (stage.s === 'ready') keep.current?.focus();
  }, [stage.s]);

  const confirm = async () => {
    if (sent.current || stage.s !== 'ready' || !confirmReady(say, stage.show, form)) return;
    sent.current = true;
    setBusy(true);
    // The record that stands before this tap (the card of an earlier erase, maybe): it is not this tap's answer.
    const before = (await eraseStatus()).job?.id ?? job?.id ?? null;
    const r = await postAnswer('/api/library-disks/erase', eraseBody(stage.token, stage.show, form));
    if (r.ok) {
      // Core began. Its record is what the sheet shows; when that read gets no answer, the sheet says so and where
      // the erase will be shown (it never closes without a word).
      const now = await reloadJob();
      setStage(now.answered ? { s: 'job' } : { s: 'refused', ...refusalText(say, 'not_answered'), repeated: false, more: t('disks.erase.seeCard') });
    } else if (r.error === 'not_answered') {
      // With no answer it is not known whether Core began: its record says. Only a NEW record that is running is
      // this tap's erase; the record that stood before, or one that ended, means nothing began. Nothing is sent again.
      const now = await reloadJob();
      setStage(now.answered && jobActive(now.job) && now.job!.id !== before ? { s: 'job' } : refused('not_answered'));
    } else setStage(refused(r.error, r.body.data));
    setBusy(false);
    onChanged();
  };

  const title = stage.s === 'ready' ? sheetTitle(say, stage.show) : t('disks.erase.button');
  return (
    <Sheet id="disk-erase" title={title} onClose={onClose}>
      <li className="space-y-3 px-4 py-3 text-sm" data-erase-sheet={stage.s}>
        {stage.s === 'reading' && <p className="text-muted">⏳ {t('disks.erase.reading')}</p>}
        {stage.s === 'refused' && (
          <>
            <p className="text-amber-300">{stage.text}</p>
            {stage.repeated && <p className="text-amber-300">{t('disks.erase.wontMend')}</p>}
            {stage.more && <p className="text-amber-300">{stage.more}</p>}
            <RawDetails text={stage.detail} />
            <div className="flex flex-wrap gap-2">
              {stage.plex && (
                <button className="bg-accent rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={busy} data-erase-plex-remove onClick={() => void plexRemove(stage.plex!)}>
                  {t('disks.erase.plexRemove')}
                </button>
              )}
              <CloseButton words={t('disks.erase.close')} />
            </div>
          </>
        )}
        {stage.s === 'plex' && (
          <div className="space-y-3" data-erase-plex={stage.tone}>
            {stage.lines.map((line, i) => (
              <p key={i} className={stage.tone === 'bad' ? 'text-amber-300' : 'text-muted'}>
                {i === 0 && stage.tone === 'wait' ? '⏳ ' : ''}
                {line}
              </p>
            ))}
            {/* The one step that goes on from here, and Close: also while it works (it goes on at home by itself). */}
            <div className="flex flex-wrap gap-2">
              {stage.next === 'again' && (
                <button className="bg-accent rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={busy} data-erase-plex-next="again" onClick={() => void plexRemove(stage.folder, stage.give)}>
                  {t('disks.erase.plexAgain')}
                </button>
              )}
              {stage.next === 'give' && (
                <button className="bg-accent rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={busy} data-erase-plex-next="give" onClick={() => void plexRemove(stage.folder, true)}>
                  {t('disks.erase.plexGive')}
                </button>
              )}
              {stage.next === 'check' && (
                <button className="bg-accent rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={busy} data-erase-plex-next="check" onClick={() => (set({ s: 'reading' }), void askCore())}>
                  {t('disks.erase.plexCheck')}
                </button>
              )}
              <CloseButton words={t('disks.erase.close')} />
            </div>
          </div>
        )}
        {stage.s === 'job' && (job ? card : <CloseWhenGone />)}
        {stage.s === 'job' && jobActive(job) && <CloseButton words={t('disks.erase.close')} />}
        {stage.s === 'ready' && <Question show={stage.show} form={form} setForm={setForm} busy={busy} keep={keep} onYes={confirm} date={(iso) => new Date(iso).toLocaleDateString(i18n.language)} />}
      </li>
    </Sheet>
  );
}

/** The erase this sheet showed is no longer on record (closed from another device): the sheet goes too. */
function CloseWhenGone() {
  const close = useSheetClose();
  useEffect(() => close(), []);
  return null;
}

/** Closes the sheet and sends nothing. */
function CloseButton({ words, refTo }: { words: string; refTo?: React.Ref<HTMLButtonElement> }) {
  const close = useSheetClose();
  return (
    <button ref={refTo} className="border-line rounded-lg border px-4 py-2 focus:ring-2 focus:ring-sky-300 focus:outline-none" onClick={close}>
      {words}
    </button>
  );
}

/** The question itself: which disk, what is on it, that it is for good, the format, the new name, the typed name, the tick. */
function Question({ show, form, setForm, busy, keep, onYes, date }: { show: EraseShow; form: EraseForm; setForm: (f: (old: EraseForm) => EraseForm) => void; busy: boolean; keep: React.Ref<HTMLButtonElement>; onYes: () => void; date: (iso: string) => string }) {
  const { t } = useTranslation();
  const say = t as Say;
  const lines = showLines(say, show, form, date);
  const format = formatLine(say, show, form);
  const badName = form.name !== '' && !nameOk(form.name);
  const field = 'bg-bg border-line w-full rounded-lg border px-3 py-2';
  return (
    <>
      <p className="text-muted text-xs">{lines.what}</p>
      {lines.warn.map((w) => (
        <p key={w} className="text-amber-300">
          {w}
        </p>
      ))}
      {lines.facts.map((f) => (
        <p key={f}>{f}</p>
      ))}
      <p className="font-medium text-red-400">{t('disks.erase.forGood')}</p>

      {kindAsked(show) && (
        <div className="space-y-1.5" role="radiogroup" aria-label={t('disks.erase.kindAsk')}>
          <p>{t('disks.erase.kindAsk')}</p>
          <div className="flex gap-2">
            {kindChoices(show).map((k) => (
              <button
                key={k}
                role="radio"
                aria-checked={form.kind === k}
                className={`min-h-11 flex-1 rounded-lg border px-3 py-2 ${form.kind === k ? 'border-accent text-accent bg-white/5 font-medium' : 'border-line'}`}
                onClick={() => setForm((f) => ({ ...f, kind: k }))}
              >
                {t(k === 'ssd' ? 'disks.erase.kindAskSsd' : 'disks.erase.kindAskHdd')}
              </button>
            ))}
          </div>
        </div>
      )}
      {format && (
        <div className={format.ok ? 'text-muted' : 'text-amber-300'}>
          <p>{format.text}</p>
          <RawDetails text={format.detail} />
        </div>
      )}

      <label className="block space-y-1">
        <span>{t('disks.erase.newName')}</span>
        <input className={field} dir="ltr" value={form.name} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
        <span className={`block text-xs ${badName ? 'text-red-400' : 'text-muted'}`}>{badName ? t('disks.err.erase_name_bad') : t('disks.erase.newNameHint')}</span>
      </label>

      <label className="block space-y-1">
        <span>{show.name === null ? t('disks.erase.typeWord') : t('disks.erase.typeName')}</span>
        {/* Letter for letter, its spaces kept as they are: this is what must be typed. */}
        {show.name !== null && (
          <bdi dir="ltr" className="bg-bg block w-fit max-w-full rounded px-2 py-1 font-mono break-words whitespace-pre-wrap" data-erase-name>
            {show.name}
          </bdi>
        )}
        {/* Never filled in by the page; the keyboard's corrections and capitals are off, a paste is allowed. */}
        <input className={field} dir="ltr" value={form.typed} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} data-erase-typed onChange={(e) => setForm((f) => ({ ...f, typed: e.target.value }))} />
      </label>

      {show.holdsCopy && (
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={form.knows} onChange={(e) => setForm((f) => ({ ...f, knows: e.target.checked }))} />
          <span>{t('disks.erase.knowsCopy')}</span>
        </label>
      )}

      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <CloseButton words={t('disks.erase.no')} refTo={keep} />
        <button className="rounded-lg bg-red-500 px-4 py-2 font-medium text-white disabled:opacity-40" disabled={busy || !confirmReady(say, show, form)} onClick={onYes}>
          {yesWords(say, show)}
        </button>
      </div>
    </>
  );
}
