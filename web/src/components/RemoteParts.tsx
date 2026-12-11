import { useRef, useState, type ReactNode } from 'react';

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

/**
 * The taps of one remote, one request at a time in the order tapped (a quick second tap cannot overtake the first),
 * each sent once. `fail` turns Core's error into the sentence shown in the remote's one slot.
 */
export function useTaps(fail: (error: string) => string) {
  const [msg, setMsg] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  /** One request; `then` gets the answer's body when Core said yes. */
  const tap = (url: string, body?: unknown, then?: (b: Record<string, unknown>) => void) => {
    setMsg(null);
    setWaiting((n) => n + 1);
    queue.current = queue.current.then(async () => {
      try {
        const r = await fetch(url, json(body));
        const b = (await r.json().catch(() => ({}))) as Record<string, unknown>;
        if (!r.ok) setMsg(fail(typeof b.error === 'string' ? b.error : 'x'));
        else then?.(b);
      } catch {
        setMsg(fail('offline'));
      } finally {
        setWaiting((n) => n - 1);
      }
    });
  };
  return { msg, setMsg, waiting, tap };
}

/** A remote's key: 44 px at least, easy to hit on a phone. */
export function Key({ k, label, aria, onTap, cls = 'h-12 w-12 text-lg', tone = '' }: { k: string; label: ReactNode; aria: string; onTap: () => void; cls?: string; tone?: string }) {
  return (
    <button type="button" data-rc-key={k} aria-label={aria} title={aria} className={`border-line bg-bg active:bg-line rounded-xl border ${cls} ${tone}`} onClick={onTap}>
      {label}
    </button>
  );
}

/** The arrows and OK. They keep their sides in Hebrew too: left is the remote's left. */
export function Pad({ press, label, ok }: { press: (k: 'up' | 'down' | 'left' | 'right' | 'ok') => void; label: (k: string) => string; ok: string }) {
  return (
    <div dir="ltr" className="grid grid-cols-3 gap-2">
      <span />
      <Key k="up" label="▲" aria={label('up')} onTap={() => press('up')} />
      <span />
      <Key k="left" label="◀" aria={label('left')} onTap={() => press('left')} />
      <Key k="ok" label={ok} aria={label('ok')} onTap={() => press('ok')} cls="h-12 w-12 text-sm font-semibold" />
      <Key k="right" label="▶" aria={label('right')} onTap={() => press('right')} />
      <span />
      <Key k="down" label="▼" aria={label('down')} onTap={() => press('down')} />
      <span />
    </div>
  );
}

/**
 * The one line under the keys, of a fixed height (the sheet stands on the bottom of the screen: a line that came and
 * went moved every key at each tap): a failure, "Sending…", or the note.
 */
export function Slot({ msg, busy, busyText, note }: { msg: string | null; busy: boolean; busyText: string; note: string }) {
  return (
    <div data-rc-slot className="flex min-h-[4rem] w-full items-start justify-center text-center text-xs leading-4">
      {msg ? (
        <p data-rc-msg role="status" className="text-amber-300">
          {msg}
        </p>
      ) : busy ? (
        <p className="text-muted">⏳ {busyText}</p>
      ) : (
        <p className="text-muted">{note}</p>
      )}
    </div>
  );
}

/** A text field that sends what is typed to the field open on the TV (its search), on Send or Enter. */
export function TypeBox({ label, send, sendLabel, extra }: { label: string; send: (text: string) => void; sendLabel: string; extra?: ReactNode }) {
  const [text, setText] = useState('');
  const go = () => {
    if (!text.trim()) return;
    send(text);
    setText('');
  };
  return (
    <div className="w-full space-y-1">
      <div className="flex gap-2">
        <input
          data-rc-text
          value={text}
          dir="auto"
          maxLength={200}
          enterKeyHint="send"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), go())}
          aria-label={label}
          placeholder={label}
          className="bg-bg border-line h-11 min-w-0 flex-1 rounded-lg border px-3 text-sm"
        />
        <button type="button" data-rc-send className="border-line h-11 shrink-0 rounded-lg border px-3 text-sm" onClick={go}>
          {sendLabel}
        </button>
      </div>
      {extra && <div className="flex justify-end gap-2">{extra}</div>}
    </div>
  );
}

/** Opens the remote when shown; lets the device go when hidden, put in the background or left (as the Apple TV's). */
export function keepOpen(open: () => void, close: () => void): () => void {
  // A phone that switches to another app often sends no `pagehide`: hidden is let go too, and shown connects again.
  const seen = () => (document.visibilityState === 'hidden' ? close() : open());
  open();
  window.addEventListener('pagehide', close);
  document.addEventListener('visibilitychange', seen);
  return () => {
    window.removeEventListener('pagehide', close);
    document.removeEventListener('visibilitychange', seen);
    close();
  };
}
