import { Fragment, useState } from 'react';

/**
 * A release name (Some.Show.S01.2160p.WEB-DL-GROUP): one line, left to right, cut at its end, so a list of them
 * is easy to scan. A tap shows it whole and another tap cuts it again: the hover title is kept for a mouse, but
 * a long press in the Android app does not show it. Opened, it wraps at its dots and dashes, not in the middle
 * of a word.
 */
export default function ReleaseName({ name, className = '' }: { name: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      dir="ltr"
      title={name}
      aria-expanded={open}
      onClick={() => setOpen((o) => !o)}
      className={`min-w-0 text-start ${open ? 'break-words' : 'truncate'} ${className}`}
    >
      {open
        ? // Split with the separators kept ("a.b" → "a", ".", "b"), and a break allowed after each one. Not a
          // lookbehind: Safari before 16.4 cannot read one, and then the whole app fails to load.
          name.split(/([._-])/).map((part, i) => (
            <Fragment key={i}>
              {part}
              {i % 2 === 1 && <wbr />}
            </Fragment>
          ))
        : name}
    </button>
  );
}
