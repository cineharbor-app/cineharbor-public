import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** GET /api/screen (core/src/routes/screenpath.ts): each player's path, the switchers, the LG TVs, the last walks. */
export interface Path {
  tv: string;
  input: string;
  inputLabel: string;
  /** Chosen by hand (HDMI 1 to 4) when the TV could not be read. */
  byHand?: boolean;
  switcher?: { id: string; port: number };
}
export interface Switcher {
  id: string;
  name: string;
  kind: 'manual' | 'aten_vs';
  ports: number;
  wired: boolean;
  /** The TV and its input it feeds (null: not set yet). */
  tv: string | null;
  input: string | null;
  inputLabel: string | null;
  inputByHand?: boolean;
  portNames: Record<string, { name: string; device?: string }>;
}
type Step = { step: 'tv' | 'input' | 'switcher'; end: string };
export interface Walk {
  at: number;
  ms: number;
  steps: Step[];
  port?: number;
}
export interface Screen {
  paths: Record<string, Path>;
  switchers: Switcher[];
  tvs: { id: string; name: string }[];
  walks: Record<string, Walk>;
  players: { key: string; name: string | null }[];
}
const send = (method: string, path: string, body?: unknown) =>
  fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) })
    .then(async (r) => ({ ok: r.ok, b: (await r.json().catch(() => ({}))) as { error?: string; why?: string; inputs?: { id: string; label: string }[] | null } }))
    .catch(() => null);

/** The card's one read of GET /api/screen, again whenever `tick` changes. */
export function useScreen(tick: unknown): { screen: Screen | null; reload: () => void } {
  const [screen, setScreen] = useState<Screen | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    void fetch('/api/screen')
      .then((r) => (r.ok ? (r.json() as Promise<Screen>) : null))
      .then((s) => live && s && setScreen(s))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [tick, n]);
  return { screen, reload: () => setN((x) => x + 1) };
}

/** LG's own ids of its first four HDMI inputs: offered by hand, always (a TV that cannot be read can still be turned). */
const HAND = ['HDMI_1', 'HDMI_2', 'HDMI_3', 'HDMI_4'];
const handLabel = (id: string) => id.replace('_', ' ');
type Read = { id: string; label: string }[] | null | 'reading' | { why: string };

/**
 * A TV's input being chosen: read from the TV (with its own labels), or by hand (HDMI 1 to 4) when it cannot be read.
 * A failed read says why (GET /api/screen/inputs/:tv answers `why`).
 */
function useInputChoice() {
  const [inputs, setInputs] = useState<Read>(null);
  const [input, setInput] = useState('');
  const [byHand, setByHand] = useState(false);
  const reset = (k: { input: string; label: string; byHand?: boolean } | null) => {
    setInputs(k && !k.byHand ? [{ id: k.input, label: k.label }] : null);
    setInput(k?.input ?? '');
    setByHand(!!k?.byHand);
  };
  const read = async (tv: string) => {
    setInputs('reading');
    const r = await send('GET', `/api/screen/inputs/${encodeURIComponent(tv)}`);
    const list = r?.ok ? (r.b.inputs ?? null) : null;
    if (list && list.length) {
      setInputs(list);
      // A hand choice stays until another input is picked; else the input kept, or the TV's first.
      if (!byHand && !list.some((i) => i.id === input)) setInput(list[0].id);
      return;
    }
    setInputs({ why: r?.ok ? (list ? 'empty' : (r.b.why ?? 'x')) : 'x' });
  };
  const label = () => (byHand ? handLabel(input) : ((Array.isArray(inputs) ? inputs.find((i) => i.id === input)?.label : undefined) ?? input));
  const body = () => ({ input, inputLabel: label(), ...(byHand ? { byHand: true } : {}) });
  return { inputs, setInputs, input, setInput, byHand, setByHand, reset, read, body };
}

function InputField({ c, tv, mark }: { c: ReturnType<typeof useInputChoice>; tv: string; mark: 'screen' | 'switcher' }) {
  const { t } = useTranslation();
  const { inputs } = c;
  const why = inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? inputs.why : null;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span>{t('screen.input')}</span>
      {Array.isArray(inputs) && (
        <select
          {...{ [`data-${mark}-input`]: '' }}
          className="bg-bg border-line rounded-lg border px-2 py-0.5"
          value={c.byHand ? '' : c.input}
          onChange={(e) => (c.setInput(e.target.value), c.setByHand(false))}
        >
          {c.byHand && <option value="">—</option>}
          {inputs.map((i) => (
            <option key={i.id} value={i.id} dir="ltr">
              {i.label}
            </option>
          ))}
        </select>
      )}
      <button {...{ [`data-${mark}-read`]: '' }} className="border-line rounded-lg border px-2 py-0.5 disabled:opacity-50" disabled={!tv || inputs === 'reading'} onClick={() => void c.read(tv)}>
        {inputs === 'reading' ? t('screen.reading') : t('screen.readInputs')}
      </button>
      {why && (
        <span {...{ [`data-${mark}-read-why`]: why }} className="w-full text-amber-300">
          {t(`screen.readWhy.${why}`, { defaultValue: t('screen.readWhy.x') })}
        </span>
      )}
      <label className="flex w-full flex-wrap items-center gap-2">
        <span className="text-muted">{t('screen.byHandPick')}</span>
        <select
          {...{ [`data-${mark}-hand`]: '' }}
          className="bg-bg border-line rounded-lg border px-2 py-0.5"
          value={c.byHand ? c.input : ''}
          onChange={(e) => (e.target.value ? (c.setInput(e.target.value), c.setByHand(true)) : (c.setByHand(false), c.setInput(Array.isArray(inputs) ? (inputs[0]?.id ?? '') : '')))}
        >
          <option value="">—</option>
          {HAND.map((id) => (
            <option key={id} value={id} dir="ltr">
              {handLabel(id)}
            </option>
          ))}
        </select>
      </label>
      {c.byHand && <span className="text-muted w-full">{t('screen.byHandNote')}</span>}
    </span>
  );
}

/**
 * "Connected to" on a player's card (screen-path-1): which LG TV, which of its inputs (read from the TV, with its own
 * labels), and optionally which switcher and port. Saved per player; walked before every play on it.
 */
export function ScreenPathRow({ device, screen, reload }: { device: string; screen: Screen | null; reload: () => void }) {
  const { t } = useTranslation();
  const path = screen?.paths[device];
  const [edit, setEdit] = useState(false);
  const [tv, setTv] = useState('');
  const c = useInputChoice();
  const [sw, setSw] = useState('');
  const [port, setPort] = useState(1);
  const [msg, setMsg] = useState<string | null>(null);
  if (!screen) return null;
  const tvName = (id: string) => screen.tvs.find((x) => x.id === id)?.name ?? t('screen.tvGone');
  const swOf = (id?: string) => screen.switchers.find((s) => s.id === id);
  const open = () => {
    setEdit(true);
    setMsg(null);
    setTv(path?.tv ?? screen.tvs[0]?.id ?? '');
    c.reset(path ? { input: path.input, label: path.inputLabel, byHand: path.byHand } : null);
    setSw(path?.switcher?.id ?? '');
    setPort(path?.switcher?.port ?? 1);
  };
  const save = async () => {
    const r = await send('PUT', `/api/screen/path/${device}`, { tv, ...c.body(), ...(sw ? { switcher: sw, port } : {}) });
    if (!r?.ok) return setMsg(t(`screen.err.${r?.b.error ?? 'x'}`, { defaultValue: t('screen.err.x') }));
    setEdit(false);
    reload();
  };
  const remove = async () => {
    await send('DELETE', `/api/screen/path/${device}`);
    setEdit(false);
    reload();
  };
  const s = swOf(path?.switcher?.id);
  return (
    <span data-screen-path={device} className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="font-medium">{t('screen.connectedTo')}</span>
      {path ? (
        <span data-screen-path-set className="text-muted">
          <bdi>{tvName(path.tv)}</bdi> · <bdi dir="ltr">{path.inputLabel}</bdi>
          {path.byHand && ` (${t('screen.byHandMark')})`}
          {path.switcher && (
            <>
              {' · '}
              {t('screen.throughSwitcher', { name: `⁨${s?.name ?? '?'}⁩`, port: path.switcher.port })}
            </>
          )}
        </span>
      ) : (
        <span className="text-muted">{t('screen.notSet')}</span>
      )}
      {!edit && (
        <button data-screen-edit className="text-muted underline" onClick={open}>
          {path ? t('screen.change') : t('screen.set')}
        </button>
      )}
      {edit && (
        <span data-screen-editor className="border-line flex w-full flex-col gap-2 rounded-lg border p-2">
          {!screen.tvs.length ? (
            <span className="text-amber-300">{t('screen.noTvs')}</span>
          ) : (
            <>
              <label className="flex flex-wrap items-center gap-2">
                <span>{t('screen.tv')}</span>
                <select data-screen-tv className="bg-bg border-line rounded-lg border px-2 py-0.5" value={tv} onChange={(e) => (setTv(e.target.value), c.setInputs(null))}>
                  {screen.tvs.map((x) => (
                    <option key={x.id} value={x.id} dir="auto">
                      {x.name}
                    </option>
                  ))}
                </select>
              </label>
              <InputField c={c} tv={tv} mark="screen" />
              <label className="flex flex-wrap items-center gap-2">
                <span>{t('screen.switcher')}</span>
                <select
                  data-screen-switcher
                  className="bg-bg border-line rounded-lg border px-2 py-0.5"
                  value={sw}
                  onChange={(e) => {
                    setSw(e.target.value);
                    // The switcher's own TV and input, when its card says them: the path goes through them.
                    const x = swOf(e.target.value);
                    if (x?.tv && x.input) {
                      setTv(x.tv);
                      c.reset({ input: x.input, label: x.inputLabel ?? x.input, byHand: x.inputByHand });
                    }
                  }}
                >
                  <option value="">{t('screen.noSwitcher')}</option>
                  {screen.switchers.map((x) => (
                    <option key={x.id} value={x.id} dir="auto">
                      {x.name}
                    </option>
                  ))}
                </select>
                {sw && (
                  <select data-screen-port aria-label={t('screen.port')} className="bg-bg border-line rounded-lg border px-2 py-0.5" value={port} onChange={(e) => setPort(Number(e.target.value))}>
                    {Array.from({ length: swOf(sw)?.ports ?? 8 }, (_, k) => k + 1).map((n) => (
                      <option key={n} value={n}>
                        {t('screen.portN', { n })}
                        {swOf(sw)?.portNames[n]?.name ? ` · ${swOf(sw)!.portNames[n].name}` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </label>
              {!screen.switchers.length && <span className="text-muted">{t('screen.switchersHint')}</span>}
              <span className="flex flex-wrap gap-2">
                <button data-screen-save className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={!tv || !c.input} onClick={() => void save()}>
                  {t('screen.save')}
                </button>
                <button className="text-muted underline" onClick={() => setEdit(false)}>
                  {t('screen.cancel')}
                </button>
                {path && (
                  <button data-screen-remove className="text-muted underline" onClick={() => void remove()}>
                    {t('screen.remove')}
                  </button>
                )}
              </span>
            </>
          )}
          {msg && <span className="text-red-400">{msg}</span>}
        </span>
      )}
    </span>
  );
}

/** The words of a walk's steps, for a line. */
function useWalkWords() {
  const { t } = useTranslation();
  return (walk: Walk) => walk.steps.map((x) => t(`screen.walk.${x.step}.${x.end}`, { port: walk.port ?? '', defaultValue: '' })).filter(Boolean);
}
/** The TV was not reached at its address (nor at a new one a search found): what to check, said under the line. */
const notReached = (walk: Walk) => walk.steps.some((x) => x.step === 'tv' && x.end === 'unreachable');
const failed = (walk: Walk) => walk.steps.some((x) => !['on', 'woken', 'switched', 'manual'].includes(x.end));

/**
 * Settings → HDMI switchers: one card per switcher (screen-path-1, the owner's addition): the TV and input it feeds,
 * how it is driven (by hand, or an ATEN through its network adapter), each port named with the device on it (and the
 * known player it is), and its remote: a tap on a port turns the TV on and to the switcher's input, and the switcher
 * to that port; the line says each step, and what to do by hand.
 */
export function SwitchersCard() {
  const { t, i18n } = useTranslation();
  const { screen, reload } = useScreen(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'manual' | 'aten_vs'>('manual');
  const [host, setHost] = useState('');
  const [tcp, setTcp] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  if (!screen) return null;
  const add = async () => {
    const r = await send('POST', '/api/screen/switchers', { name, kind, ports: 8, ...(kind === 'aten_vs' && host ? { host: host.trim(), tcpPort: Number(tcp) } : {}) });
    if (!r?.ok) return setMsg(t('screen.err.bad_switcher'));
    setAdding(false);
    setName('');
    setHost('');
    setTcp('');
    reload();
  };
  return (
    <div data-switchers className="bg-panel border-line mt-3 space-y-3 rounded-xl border p-4 text-sm">
      <h3 className="font-medium">{t('screen.switchersTitle')}</h3>
      <p className="text-muted text-xs">{t('screen.switchersHelp')}</p>
      {screen.switchers.map((s) => (
        <SwitcherBox key={s.id} s={s} screen={screen} reload={reload} dir={i18n.dir()} />
      ))}
      {!adding ? (
        <button data-switcher-add className="border-line rounded-lg border px-2 py-0.5 text-xs" onClick={() => (setAdding(true), setMsg(null))}>
          {t('screen.addSwitcher')}
        </button>
      ) : (
        <div className="border-line flex flex-col gap-2 rounded-lg border p-2 text-xs">
          <label className="flex flex-wrap items-center gap-2">
            <span>{t('screen.switcherName')}</span>
            <input data-switcher-name className="bg-bg border-line rounded-lg border px-2 py-0.5" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="flex flex-wrap items-center gap-2">
            <span>{t('screen.switcherKind')}</span>
            <select data-switcher-kind className="bg-bg border-line rounded-lg border px-2 py-0.5" value={kind} onChange={(e) => setKind(e.target.value as 'manual' | 'aten_vs')}>
              <option value="manual">{t('screen.kindManual')}</option>
              <option value="aten_vs">{t('screen.kindAten')}</option>
            </select>
          </label>
          {kind === 'aten_vs' && <AdapterFields host={host} setHost={setHost} tcp={tcp} setTcp={setTcp} />}
          <span className="flex gap-2">
            <button data-switcher-save className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={!name.trim()} onClick={() => void add()}>
              {t('screen.save')}
            </button>
            <button className="text-muted underline" onClick={() => setAdding(false)}>
              {t('screen.cancel')}
            </button>
          </span>
          {msg && <span className="text-red-400">{msg}</span>}
        </div>
      )}
    </div>
  );
}

function AdapterFields({ host, setHost, tcp, setTcp }: { host: string; setHost: (v: string) => void; tcp: string; setTcp: (v: string) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <span className="text-muted">{t('screen.atenHelp')}</span>
      <label className="flex flex-wrap items-center gap-2">
        <span>{t('screen.adapterAddress')}</span>
        <input data-switcher-host dir="ltr" className="bg-bg border-line w-36 rounded-lg border px-2 py-0.5" value={host} onChange={(e) => setHost(e.target.value)} />
        <span>{t('screen.adapterPort')}</span>
        <input data-switcher-tcp dir="ltr" inputMode="numeric" className="bg-bg border-line w-20 rounded-lg border px-2 py-0.5" value={tcp} onChange={(e) => setTcp(e.target.value.replace(/\D/g, '').slice(0, 5))} />
      </label>
    </>
  );
}

/** One switcher's card: what it feeds, its adapter, its ports with their names, and its remote. */
function SwitcherBox({ s, screen, reload, dir }: { s: Switcher; screen: Screen; reload: () => void; dir: 'ltr' | 'rtl' }) {
  const { t } = useTranslation();
  const words = useWalkWords();
  const [feeds, setFeeds] = useState(false);
  const [tv, setTv] = useState(s.tv ?? screen.tvs[0]?.id ?? '');
  const c = useInputChoice();
  const [naming, setNaming] = useState<number | null>(null);
  const [portName, setPortName] = useState('');
  const [portDevice, setPortDevice] = useState('');
  const [adapter, setAdapter] = useState(false);
  const [host, setHost] = useState('');
  const [tcp, setTcp] = useState('');
  const [tap, setTap] = useState<{ port: number; since: number } | null>(null);
  const [walk, setWalk] = useState<Walk | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // After a tap: the walk of it, read every 1.5 s for 60 s at most.
  useEffect(() => {
    if (!tap) return;
    let stop = false;
    setWalk(null);
    void (async () => {
      const until = Date.now() + 60_000;
      while (!stop && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 1500));
        const r = await fetch(`/api/screen/switchers/${s.id}/walk`)
          .then((x) => (x.ok ? (x.json() as Promise<{ walk: Walk | null }>) : null))
          .catch(() => null);
        if (stop) return;
        if (r?.walk && r.walk.at >= tap.since - 5000 && r.walk.port === tap.port) return void setWalk(r.walk);
      }
    })();
    return () => {
      stop = true;
    };
  }, [tap, s.id]);
  const tvName = (id: string | null) => screen.tvs.find((x) => x.id === id)?.name ?? t('screen.tvGone');
  const saveFeeds = async () => {
    const r = await send('PATCH', `/api/screen/switchers/${s.id}`, { tv, ...c.body() });
    if (!r?.ok) return setMsg(t(`screen.err.${r?.b.error ?? 'x'}`, { defaultValue: t('screen.err.x') }));
    setFeeds(false);
    reload();
  };
  const saveAdapter = async () => {
    const r = await send('PATCH', `/api/screen/switchers/${s.id}`, { host: host.trim(), tcpPort: Number(tcp) });
    if (!r?.ok) return setMsg(t('screen.err.x'));
    setAdapter(false);
    reload();
  };
  const saveName = async (port: number) => {
    const r = await send('PUT', `/api/screen/switchers/${s.id}/ports/${port}`, { name: portName, ...(portDevice ? { device: portDevice } : {}) });
    if (!r?.ok) return setMsg(t('screen.err.x'));
    setNaming(null);
    reload();
  };
  const press = async (port: number) => {
    setMsg(null);
    const r = await send('POST', `/api/screen/switchers/${s.id}/press/${port}`);
    if (!r?.ok) return setMsg(t(`screen.press.${r?.b.error ?? 'x'}`, { defaultValue: t('screen.err.x') }));
    setTap({ port, since: (r.b as { since?: number }).since ?? Date.now() });
  };
  const playerName = (key?: string) => (key ? (screen.players.find((p) => p.key === key)?.name ?? null) : null);
  return (
    <div data-switcher={s.id} className="border-line space-y-2 rounded-lg border p-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">
          <bdi>{s.name}</bdi>
        </span>
        <span className="text-muted">{s.kind === 'aten_vs' && s.wired ? t('screen.byAdapter') : t('screen.byHand')}</span>
        <button className="text-muted ms-auto underline" onClick={() => void send('DELETE', `/api/screen/switchers/${s.id}`).then(reload)}>
          {t('screen.remove')}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span>{t('screen.feeds')}</span>
        {s.tv ? (
          <span data-switcher-feeds className="text-muted">
            <bdi>{tvName(s.tv)}</bdi> · <bdi dir="ltr">{s.inputLabel ?? s.input}</bdi>
            {s.inputByHand && ` (${t('screen.byHandMark')})`}
          </span>
        ) : (
          <span className="text-amber-300">{t('screen.feedsNotSet')}</span>
        )}
        {!feeds && (
          <button
            data-switcher-feeds-edit
            className="text-muted underline"
            onClick={() => (setFeeds(true), c.reset(s.input ? { input: s.input, label: s.inputLabel ?? s.input, byHand: s.inputByHand } : null))}
          >
            {s.tv ? t('screen.change') : t('screen.set')}
          </button>
        )}
      </div>
      {feeds && (
        <div className="border-line flex flex-col gap-2 rounded-lg border p-2">
          <label className="flex flex-wrap items-center gap-2">
            <span>{t('screen.tv')}</span>
            <select data-switcher-tv className="bg-bg border-line rounded-lg border px-2 py-0.5" value={tv} onChange={(e) => (setTv(e.target.value), c.setInputs(null))}>
              {screen.tvs.map((x) => (
                <option key={x.id} value={x.id} dir="auto">
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <InputField c={c} tv={tv} mark="switcher" />
          <span className="flex gap-2">
            <button data-switcher-feeds-save className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={!tv || !c.input} onClick={() => void saveFeeds()}>
              {t('screen.save')}
            </button>
            <button className="text-muted underline" onClick={() => setFeeds(false)}>
              {t('screen.cancel')}
            </button>
          </span>
        </div>
      )}
      {s.kind === 'aten_vs' &&
        (adapter ? (
          <div className="border-line flex flex-col gap-2 rounded-lg border p-2">
            <AdapterFields host={host} setHost={setHost} tcp={tcp} setTcp={setTcp} />
            <span className="flex gap-2">
              <button className="bg-accent rounded-lg px-3 py-1 font-medium text-black" onClick={() => void saveAdapter()}>
                {t('screen.save')}
              </button>
              <button className="text-muted underline" onClick={() => setAdapter(false)}>
                {t('screen.cancel')}
              </button>
            </span>
          </div>
        ) : (
          <button className="text-muted underline" onClick={() => setAdapter(true)}>
            {s.wired ? t('screen.adapterChange') : t('screen.adapterSet')}
          </button>
        ))}
      <ul className="space-y-1">
        {Array.from({ length: s.ports }, (_, k) => k + 1).map((n) => {
          const named = s.portNames[n];
          return (
            <li key={n} data-switcher-port={n} className="flex flex-wrap items-center gap-2">
              <button data-switcher-press={n} className="border-line min-w-20 rounded-lg border px-2 py-1 disabled:opacity-50" disabled={!s.tv} onClick={() => void press(n)}>
                {t('screen.portN', { n })}
              </button>
              {naming === n ? (
                <span className="flex flex-wrap items-center gap-2">
                  <input data-switcher-port-name className="bg-bg border-line w-40 rounded-lg border px-2 py-0.5" value={portName} placeholder={t('screen.portNameHint')} onChange={(e) => setPortName(e.target.value)} />
                  {screen.players.length > 0 && (
                    <select
                      data-switcher-port-device
                      className="bg-bg border-line max-w-40 rounded-lg border px-2 py-0.5"
                      value={portDevice}
                      onChange={(e) => {
                        setPortDevice(e.target.value);
                        if (!portName.trim()) setPortName(playerName(e.target.value) ?? '');
                      }}
                    >
                      <option value="">{t('screen.portNoDevice')}</option>
                      {screen.players.map((p) => (
                        <option key={p.key} value={p.key} dir="auto">
                          {p.name ?? t('screen.unnamedPlayer')}
                        </option>
                      ))}
                    </select>
                  )}
                  <button data-switcher-port-save className="bg-accent rounded-lg px-2 py-0.5 font-medium text-black" onClick={() => void saveName(n)}>
                    {t('screen.save')}
                  </button>
                  <button className="text-muted underline" onClick={() => setNaming(null)}>
                    {t('screen.cancel')}
                  </button>
                </span>
              ) : (
                <>
                  <span className={named ? '' : 'text-muted'}>{named ? <bdi>{named.name}</bdi> : t('screen.portNotNamed')}</span>
                  <button
                    data-switcher-port-edit={n}
                    className="text-muted underline"
                    onClick={() => {
                      setNaming(n);
                      setPortName(named?.name ?? '');
                      setPortDevice(named?.device ?? '');
                    }}
                  >
                    {named ? t('screen.change') : t('screen.portName')}
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {!s.tv && <p className="text-muted">{t('screen.feedsFirst')}</p>}
      {tap && (
        <p data-switcher-line role="status" className={walk && failed(walk) ? 'text-amber-300' : 'text-muted'}>
          <bdi dir={dir}>{walk ? `${t('screen.walkLeadPort', { n: tap.port })} ${words(walk).join(' · ')}` : t('screen.pressing', { n: tap.port })}</bdi>
        </p>
      )}
      {tap && walk && notReached(walk) && (
        <p data-switcher-not-reached className="text-amber-300">
          {t('screen.tvNotReached')}
        </p>
      )}
      {msg && <p className="text-red-400">{msg}</p>}
    </div>
  );
}

/**
 * The walk of the path before a play, under the watch button (or the Apple TV card): read every 2 s for 90 s at most
 * until the walk of this play is there; then each step in plain words, with what to do by hand.
 */
export function PathLine({ device, since }: { device: string; since: number | null }) {
  const { t, i18n } = useTranslation();
  const walkWords = useWalkWords();
  const [walk, setWalk] = useState<Walk | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    setWalk(null);
    if (since === null) return;
    let stop = false;
    void (async () => {
      const until = Date.now() + 90_000;
      while (!stop && Date.now() < until) {
        const r = await fetch(`/api/screen/walk/${device}`)
          .then((x) => (x.ok ? (x.json() as Promise<{ walk: Walk | null; path: boolean }>) : null))
          .catch(() => null);
        if (stop) return;
        if (r && !r.path) return;
        if (r?.walk && r.walk.at >= since - 5000) return void setWalk(r.walk);
        await new Promise((res) => setTimeout(res, 2000));
      }
    })();
    return () => {
      stop = true;
      live.current = false;
    };
  }, [device, since]);
  if (!walk) return null;
  const words = walkWords(walk);
  const bad = walk.steps.some((s) => !['on', 'woken', 'switched', 'manual'].includes(s.end));
  return (
    <span data-path-line={device} role="status" className={`basis-full text-xs ${bad ? 'text-amber-300' : 'text-muted'}`}>
      <bdi dir={i18n.dir()}>
        {t('screen.walkLead')} {words.join(' · ')}
      </bdi>
      {notReached(walk) && (
        <span data-path-not-reached className="block">
          {t('screen.tvNotReached')}
        </span>
      )}
    </span>
  );
}
