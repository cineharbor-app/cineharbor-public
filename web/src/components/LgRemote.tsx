import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet from './Sheet.tsx';
import { CloseRow } from './GoogleTvRemote.tsx';
import { Key, Pad, Slot, TypeBox, keepOpen, useTaps } from './RemoteParts.tsx';

const base = (id: string) => `/api/lgremote/${encodeURIComponent(id)}`;
type Opened = { ok: true; screen: 'on' | 'off' | 'unknown' } | { ok: false; error: string; canWake?: boolean };

/**
 * Settings → TVs → an LG TV → Remote: the buttons of the LG app's remote. Shown, Core asks the TV whether it is on and
 * makes its pointer connection; a TV that does not answer says so, with Turn on when CineHarbor can wake it. One tap,
 * one button, sent once.
 */
export default function LgRemoteSheet({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Sheet id="lg-remote" title={t('rc.titleOf', { name: `⁨${name}⁩` })} onClose={onClose}>
      <li className="px-4 py-3">
        <LgRemoteBody id={id} />
        <CloseRow />
      </li>
    </Sheet>
  );
}

function LgRemoteBody({ id }: { id: string }) {
  const { t } = useTranslation();
  const fail = (e: string) => t(`rc.lg.fail.${e}`, { defaultValue: t('rc.lg.fail.x') });
  const { msg, setMsg, waiting, tap } = useTaps(fail);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [waking, setWaking] = useState(false);
  const [list, setList] = useState<{ kind: 'inputs' | 'apps'; items: { id: string; label: string }[] } | null>(null);
  const [numbers, setNumbers] = useState(false);
  const open = () =>
    fetch(`${base(id)}/open`, { method: 'POST' })
      .then(async (r) => setOpened((await r.json().catch(() => ({ ok: false, error: 'x' }))) as Opened))
      .catch(() => setOpened({ ok: false, error: 'offline' }));
  useEffect(
    () =>
      keepOpen(
        () => void open(),
        () => void (navigator.sendBeacon?.(`${base(id)}/close`) || fetch(`${base(id)}/close`, { method: 'POST', keepalive: true }).catch(() => {})),
      ),
    [id],
  );
  const name = (k: string) => t(`rc.lg.key.${k}`);
  const button = (k: string) => tap(`${base(id)}/button`, { key: k });
  const small = 'h-11 min-w-[4.5rem] px-2 text-sm';
  if (!opened) return <p className="text-muted py-6 text-center text-sm">⏳ {t('rc.lg.connecting')}</p>;
  if (!opened.ok) {
    const wake = async () => {
      setWaking(true);
      const r = await fetch(`${base(id)}/turn-on`, { method: 'POST' }).catch(() => null);
      setWaking(false);
      if (r?.ok) void open();
      else setMsg(fail(((await r?.json().catch(() => null)) as { error?: string } | null)?.error ?? 'tv_off'));
    };
    return (
      <div data-lg-off={opened.error} className="space-y-3 py-2 text-sm">
        <p className="text-amber-300">{fail(opened.error)}</p>
        {opened.error === 'tv_off' && (opened.canWake ? (
          <button data-lg-turn-on className="bg-accent h-11 w-full rounded-lg text-sm font-medium text-black disabled:opacity-50" disabled={waking} onClick={() => void wake()}>
            {waking ? `⏳ ${t('rc.lg.turningOn')}` : t('rc.lg.turnOn')}
          </button>
        ) : (
          <p className="text-muted text-xs">{t('rc.lg.noWake')}</p>
        ))}
        <button className="border-line h-11 w-full rounded-lg border text-sm" onClick={() => (setOpened(null), void open())}>
          {t('rc.lg.tryAgain')}
        </button>
        {msg && <p className="text-amber-300">{msg}</p>}
      </div>
    );
  }
  const loadList = (kind: 'inputs' | 'apps') =>
    tap(`${base(id)}/${kind}`, {}, (b) => {
      const raw = (kind === 'inputs' ? b.inputs : b.apps) as { id: string; label?: string; title?: string }[] | undefined;
      setList({ kind, items: (raw ?? []).map((x) => ({ id: x.id, label: x.label ?? x.title ?? x.id })) });
    });
  return (
    <div data-lg-remote={id} className="flex w-full flex-col items-center gap-3 py-1">
      {opened.screen === 'off' && <p className="text-xs text-amber-300">{t('rc.lg.screenOff')}</p>}
      <div className="flex flex-wrap justify-center gap-2">
        <Key k="power_off" label={`⏻ ${name('power_off')}`} aria={name('power_off')} onTap={() => tap(`${base(id)}/power-off`)} cls={small} />
        <Key k="inputs" label={name('inputs')} aria={name('inputs')} onTap={() => loadList('inputs')} cls={small} />
        <Key k="settings" label={`⚙ ${name('settings')}`} aria={name('settings')} onTap={() => button('settings')} cls={small} />
        <Key k="quick" label={name('quick')} aria={name('quick')} onTap={() => button('quick')} cls={small} />
      </div>
      {list && (
        <div data-lg-list={list.kind} className="border-line w-full rounded-lg border p-2">
          <div className="text-muted mb-1 flex items-center justify-between text-xs">
            <span>{t(list.kind === 'inputs' ? 'rc.lg.pickInput' : 'rc.lg.pickApp')}</span>
            <button className="px-2" aria-label={t('rc.close')} onClick={() => setList(null)}>
              ✕
            </button>
          </div>
          {list.items.length ? (
            <div className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
              {list.items.map((x) => (
                <button key={x.id} data-lg-pick={x.id} className="border-line bg-bg h-11 rounded-lg border px-3 text-sm" onClick={() => (tap(`${base(id)}/${list.kind === 'inputs' ? 'input' : 'app'}`, list.kind === 'inputs' ? { input: x.id } : { app: x.id }), setList(null))}>
                  {/* The TV's own words for it: often English, isolated. */}
                  <bdi>{x.label}</bdi>
                </button>
              ))}
            </div>
          ) : (
            <p className="text-muted text-xs">{t('rc.lg.emptyList')}</p>
          )}
        </div>
      )}
      <Pad press={(k) => button(k)} label={(k) => name(k)} ok={t('rc.ok')} />
      <div className="flex flex-wrap justify-center gap-2">
        <Key k="back" label={name('back')} aria={name('back')} onTap={() => button('back')} cls={small} />
        <Key k="home" label={name('home')} aria={name('home')} onTap={() => button('home')} cls={small} />
        <Key k="exit" label={name('exit')} aria={name('exit')} onTap={() => button('exit')} cls={small} />
      </div>
      <div dir="ltr" className="flex flex-wrap items-center justify-center gap-4">
        <div className="flex flex-col items-center gap-1">
          <Key k="vol_up" label="＋" aria={name('vol_up')} onTap={() => button('vol_up')} />
          <span className="text-muted text-[10px]">{name('vol')}</span>
          <Key k="vol_down" label="－" aria={name('vol_down')} onTap={() => button('vol_down')} />
        </div>
        <Key k="mute" label="🔇" aria={name('mute')} onTap={() => button('mute')} />
        <div className="flex flex-col items-center gap-1">
          <Key k="ch_up" label="▲" aria={name('ch_up')} onTap={() => button('ch_up')} />
          <span className="text-muted text-[10px]">{name('ch')}</span>
          <Key k="ch_down" label="▼" aria={name('ch_down')} onTap={() => button('ch_down')} />
        </div>
      </div>
      <div dir="ltr" className="flex flex-wrap justify-center gap-2">
        <Key k="rewind" label="⏪" aria={name('rewind')} onTap={() => button('rewind')} />
        <Key k="play" label="▶" aria={name('play')} onTap={() => button('play')} />
        <Key k="pause" label="❚❚" aria={name('pause')} onTap={() => button('pause')} />
        <Key k="stop" label="■" aria={name('stop')} onTap={() => button('stop')} />
        <Key k="ff" label="⏩" aria={name('ff')} onTap={() => button('ff')} />
      </div>
      <div dir="ltr" className="flex justify-center gap-2">
        {(['red', 'green', 'yellow', 'blue'] as const).map((c) => (
          <Key key={c} k={c} label="" aria={name(c)} onTap={() => button(c)} cls="h-9 w-14" tone={{ red: '!bg-red-600', green: '!bg-green-600', yellow: '!bg-yellow-400', blue: '!bg-blue-600' }[c]} />
        ))}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Key k="numbers" label={name('numbers')} aria={name('numbers')} onTap={() => setNumbers((v) => !v)} cls={small} />
        <Key k="apps" label={name('apps')} aria={name('apps')} onTap={() => loadList('apps')} cls={small} />
        <Key k="info" label={name('info')} aria={name('info')} onTap={() => button('info')} cls={small} />
      </div>
      {numbers && (
        <div data-lg-numbers dir="ltr" className="grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((n) => (
            <Key key={n} k={`n${n}`} label={n} aria={n} onTap={() => button(`n${n}`)} />
          ))}
          <span />
          <Key k="n0" label="0" aria="0" onTap={() => button('n0')} />
          <span />
        </div>
      )}
      <TouchPad id={id} tap={tap} label={t('rc.lg.pad')} />
      <TypeBox
        label={t('rc.typeHere')}
        sendLabel={t('rc.send')}
        send={(text) => tap(`${base(id)}/text`, { text })}
        extra={
          <>
            <Key k="backspace" label="⌫" aria={name('backspace')} onTap={() => tap(`${base(id)}/backspace`)} cls="h-10 w-12 text-base" />
            <Key k="enter" label="↵" aria={name('enter')} onTap={() => tap(`${base(id)}/enter`)} cls="h-10 w-12 text-base" />
          </>
        }
      />
      <Slot msg={msg} busy={waiting > 0} busyText={t('rc.lg.sending')} note={t('rc.lg.note')} />
    </div>
  );
}

/**
 * The touch pad: a finger moved on it moves the TV's pointer (the moves of a tenth of a second sent as one), a tap is
 * a click. The moves go in the remote's one queue, so they keep their order with the buttons.
 */
function TouchPad({ id, tap, label }: { id: string; tap: (url: string, body?: unknown) => void; label: string }) {
  const last = useRef<{ x: number; y: number; moved: number; at: number } | null>(null);
  const sum = useRef({ dx: 0, dy: 0 });
  const timer = useRef<number | null>(null);
  const flush = () => {
    timer.current = null;
    const { dx, dy } = sum.current;
    sum.current = { dx: 0, dy: 0 };
    if (Math.round(dx) || Math.round(dy)) tap(`${base(id)}/pad`, { move: { dx: Math.round(dx), dy: Math.round(dy) } });
  };
  return (
    <div
      data-lg-pad
      role="application"
      aria-label={label}
      dir="ltr"
      className="border-line bg-bg text-muted flex h-32 w-full touch-none items-center justify-center rounded-xl border text-xs select-none"
      onPointerDown={(e) => {
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        last.current = { x: e.clientX, y: e.clientY, moved: 0, at: Date.now() };
      }}
      onPointerMove={(e) => {
        const l = last.current;
        if (!l) return;
        const dx = e.clientX - l.x;
        const dy = e.clientY - l.y;
        l.x = e.clientX;
        l.y = e.clientY;
        l.moved += Math.abs(dx) + Math.abs(dy);
        sum.current.dx += dx * 1.5;
        sum.current.dy += dy * 1.5;
        timer.current ??= window.setTimeout(flush, 100);
      }}
      onPointerUp={() => {
        const l = last.current;
        last.current = null;
        // A short touch that hardly moved is a click.
        if (l && l.moved < 6 && Date.now() - l.at < 400) tap(`${base(id)}/pad`, { click: true });
      }}
      onPointerCancel={() => (last.current = null)}
    >
      {label}
    </div>
  );
}
