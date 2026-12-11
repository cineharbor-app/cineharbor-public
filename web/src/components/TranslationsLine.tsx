import { useState } from 'react';
import { translatedRetimeLine } from '../subtiming.ts';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, type TranslationRow } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { translateFailText } from '../translateText.ts';
import { homeLine, pausedNote, queueNote, rowWord } from '../translatewindow.ts';

/**
 * Home: one line while a translation into Hebrew asked from here is not over (Core's record, asked every half
 * minute; nothing asked costs Core nothing). A tap opens the rows in place: each title with a link to its page and
 * how it goes; the ended ones of the last day show only there. The words are chosen by `homeLine` and `rowWord`
 * (translatewindow.ts, tested in core/test/translatewindow.test.ts).
 */
export default function TranslationsLine() {
  const { t } = useTranslation();
  const { data } = usePoll(() => api.translations(), 30_000);
  const [open, setOpen] = useState(false);
  const rows = data ?? [];
  const say = (parts: { key: string; values?: Record<string, unknown> }[]) => parts.map((p) => t(p.key, p.values)).join('');
  const parts = homeLine(rows);
  if (!parts) return null;
  const line = say(parts);
  // Subtitles stopped on purpose: said once, under the rows (what is in the line starts by itself when they are back).
  const paused = pausedNote(rows);
  const stateText = (r: TranslationRow) =>
    `${say(rowWord(r))}${r.state === 'failed' ? translateFailText(t, { message: r.reason ?? 'failed_reason', codec: r.codec, words: r.words }, r.kind).text : ''}`;
  return (
    <div className="bg-panel border-line mb-4 rounded-xl border px-3 py-2 text-xs">
      <button className="w-full text-start" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        💬 {line} <span className="text-muted">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-1.5">
          <ul className="space-y-1.5">
            {rows.map((r) => (
              <li key={r.key} className="[overflow-wrap:anywhere]">
                {r.page ? (
                  <Link to={r.page} className="font-medium underline">
                    <bdi>{r.title}</bdi>
                  </Link>
                ) : (
                  <bdi className="font-medium">{r.title}</bdi>
                )}
                {' — '}
                <span className={r.state === 'failed' ? 'text-red-400' : r.state === 'done' ? 'text-green-400' : 'text-muted'}>{stateText(r)}</span>
                {/* The re-time to the sound owed after the translation, while the record stays (subtiming.ts). */}
                {r.state === 'done' && (() => {
                  const line = translatedRetimeLine(r.retime);
                  return line ? <span className="text-muted"> · {t(line.key, line.values)}</span> : null;
                })()}
              </li>
            ))}
          </ul>
          {paused && <p className="text-amber-300">{say(paused)}</p>}
          {/* Only while a translation is in the line (a re-time alone keeps the line too). */}
          {queueNote(rows) && <p className="text-muted">{t('subs.queue.note')}</p>}
        </div>
      )}
    </div>
  );
}
