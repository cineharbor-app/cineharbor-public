import type { ReactNode } from 'react';

/**
 * Just enough Markdown for the app's own guides (docs/*-HE.md): headings, paragraphs, lists, tables, **bold**,
 * `code` and [links](…). HTML in the text (the <div dir> boxes GitHub needs) is dropped, never drawn. Code and paths
 * keep their left-to-right order inside the Hebrew.
 */
function inline(raw: string): ReactNode[] {
  // The <span dir="ltr"> boxes GitHub needs around paths: code is drawn left to right here anyway.
  const text = raw.replace(/<\/?span[^>]*>/g, '');
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={k++}>{m[1]}</strong>);
    else if (m[2])
      out.push(
        <code key={k++} dir="ltr" className="bg-panel rounded px-1 text-xs">
          {m[2]}
        </code>,
      );
    else out.push(/^https?:/.test(m[4]) ? <a key={k++} className="text-accent underline" href={m[4]} target="_blank" rel="noreferrer">{m[3]}</a> : <span key={k++}>{m[3]}</span>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function MiniMarkdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t || /^<\/?div\b/.test(t) || /^(-{3,}|\*{3,})$/.test(t)) {
      i++;
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(t);
    if (h) {
      const size = h[1].length === 1 ? 'text-xl' : h[1].length === 2 ? 'text-lg' : 'text-base';
      blocks.push(<p key={k++} className={`${size} mt-5 font-semibold`}>{inline(h[2])}</p>);
      i++;
      continue;
    }
    if (t.startsWith('```')) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith('```'); i++) code.push(lines[i]);
      i++;
      blocks.push(<pre key={k++} dir="ltr" className="bg-panel overflow-x-auto rounded p-2 text-xs">{code.join('\n')}</pre>);
      continue;
    }
    if (t.startsWith('|')) {
      const rows: string[][] = [];
      for (; i < lines.length && lines[i].trim().startsWith('|'); i++) {
        const cells = lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
      }
      blocks.push(
        <div key={k++} className="overflow-x-auto">
          <table className="text-xs">
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri} className={ri === 0 ? 'font-semibold' : ''}>
                  {r.map((c, ci) => (
                    <td key={ci} className="border-line border p-1 align-top">{inline(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const list = /^(\d+\.|[-*])\s+/;
    if (list.test(t)) {
      const ordered = /^\d+\./.test(t);
      // Items, each with the lines of a list indented under it (one level is enough for the guides).
      const items: { text: string; sub: string[] }[] = [];
      for (; i < lines.length; i++) {
        const raw = lines[i];
        const lt = raw.trim();
        if (!list.test(lt)) break;
        if (/^\s{2,}/.test(raw) && items.length) items[items.length - 1].sub.push(lt.replace(list, ''));
        else items.push({ text: lt.replace(list, ''), sub: [] });
      }
      const cls = `${ordered ? 'list-decimal' : 'list-disc'} space-y-1 ps-5`;
      const lis = items.map((it, n) => (
        <li key={n}>
          {inline(it.text)}
          {it.sub.length > 0 && (
            <ul className="mt-1 list-disc space-y-1 ps-5">
              {it.sub.map((x, m) => (
                <li key={m}>{inline(x)}</li>
              ))}
            </ul>
          )}
        </li>
      ));
      blocks.push(ordered ? <ol key={k++} className={cls}>{lis}</ol> : <ul key={k++} className={cls}>{lis}</ul>);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i].trim() && !/^(#|\||```|<|\d+\.\s|[-*]\s)/.test(lines[i].trim()); i++) para.push(lines[i].trim().replace(/^>\s?/, ''));
    if (!para.length) {
      i++;
      continue;
    }
    blocks.push(<p key={k++} className="my-2 leading-relaxed">{inline(para.join(' '))}</p>);
  }
  return <div className="text-sm">{blocks}</div>;
}
