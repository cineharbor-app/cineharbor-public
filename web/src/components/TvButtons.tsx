import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Named, NAME_MARK } from "./Av1Note.tsx";
import AppleTvButtons from "./AppleTvButtons.tsx";
import { offerUndo } from "./UndoBar.tsx";
import { noteCoreClock, tapOrder, type TapFrom } from "../watch.ts";

export type TvView = {
  id: string;
  name: string;
  kind: "lg" | "plex";
  open: boolean;
  paired: boolean;
  canWake: boolean;
  model?: string;
  ip?: string;
  pairing?: { state: "waiting" | "failed"; error?: string };
  /** Whether it plays AV1 as it is, when Core learned that; absent: not known. */
  av1?: "no" | "yes";
};
export type PlayQuery = {
  kind: "movie" | "episode";
  imdb?: string | null;
  tmdb?: number | string | null;
  tvdb?: number | string | null;
  season?: number;
  episode?: number;
  title?: string;
  year?: number;
};

// One lookup for all the buttons on a page (episode lists have many), refreshed after 30 seconds.
// null: the lookup failed (Core restarting, no connection). That is not "no TVs", so it is not kept:
// the next ask tries again.
let cache: { at: number; list: Promise<TvView[] | null> } | null = null;
export const loadTvs = (fresh = false) => {
  if (fresh || !cache || Date.now() - cache.at > 30_000) {
    const mine = {
      at: Date.now(),
      list: fetch("/api/tvs")
        .then((r) => {
          // The Mac's clock, for the tap time every play order carries (watch.ts tapOrder).
          noteCoreClock(r.headers.get("date"));
          return r.ok ? (r.json() as Promise<TvView[]>) : null;
        })
        .catch(() => null),
    };
    cache = mine;
    void mine.list.then((l) => {
      if (!l && cache === mine) cache = null;
    });
  }
  return cache.list;
};

/**
 * "Watch on TV": a button per TV — Plex open there, or an LG TV paired to be turned on. A tap plays the
 * item there (turning the TV on and opening Plex first when needed).
 */
export default function TvButtons({
  q,
  itemKey,
  cls = "rounded border px-2 py-0.5 text-xs",
  check = false,
  from,
}: {
  q?: PlayQuery;
  itemKey?: string;
  cls?: string;
  /** The page the buttons are on, for the log of play orders (Core: tv/playorders.ts). */
  from: string;
  /** On a page about one title: say, before any tap, when a TV is known not to play this title's format as it is. */
  check?: boolean;
}) {
  const { t } = useTranslation();
  const { usable, busy, play, lines } = useTvPlay(itemKey, q, check);
  return (
    <>
      {usable.map((tv, i) => (
        <button
          key={tv.id}
          className={`${cls} whitespace-nowrap border-violet-400/60 text-violet-300 disabled:opacity-50 ${tv.open ? "" : "opacity-80"}`}
          disabled={busy}
          onClick={() => play(tv, false, { from, row: i })}
          title={tv.open ? t("tvs.openNow") : t("tvs.willTurnOn")}
        >
          📺 {tv.name}
          {!tv.open && " 💤"}
        </button>
      ))}
      {/* Each paired Apple TV beside them (A1): its own buttons and its own line under them. */}
      <AppleTvButtons itemKey={itemKey} q={q ? playItem(itemKey, q).q : undefined} cls={cls} from={from} />
      {lines}
    </>
  );
}

/**
 * The TV part of a play, for the buttons above and the watch sheet (components/WatchButton.tsx): the TVs that can
 * play (Plex open there, or an LG TV paired to be turned on), the play, and the lines under the button: before any
 * tap the quiet AV1 line (`check`), after one how the play went. `fromStart`: the sheet's "From the start".
 */
export function useTvPlay(itemKey: string | undefined, q: PlayQuery | undefined, check: boolean): { usable: TvView[]; busy: boolean; play: (tv: TvView, fromStart?: boolean, tap?: TapFrom) => Promise<void>; lines: ReactNode } {
  const { t } = useTranslation();
  const [tvs, setTvs] = useState<TvView[]>([]);
  const [msg, setMsg] = useState<{
    id: string;
    ok: boolean;
    text: string;
    // Neither good nor bad news (it is not known how it ended): said in grey.
    muted?: boolean;
  } | null>(null);
  // A play Core answered "on its way" for: followed until it plays, fails, or 2.5 minutes pass.
  const [follow, setFollow] = useState<{ tv: TvView; key: string; start: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!follow) return;
    const { tv, key, start } = follow;
    let live = true;
    const end = (m: { ok: boolean; text: string; muted?: boolean }) => {
      if (!live) return;
      setFollow(null);
      setMsg({ id: tv.id, ...m });
      if (m.ok) setTimeout(() => setMsg((x) => (x?.id === tv.id && x.ok ? null : x)), 8000);
    };
    // Every second for the running count; Core is asked every 5 s.
    const clock = setInterval(() => {
      setNow(Date.now());
      // (Two and a half minutes for the TV, and half a minute more when Plex fixes the subtitles first.)
      if (Date.now() - start > 180_000) end({ ok: false, muted: true, text: t("tvs.pendingUnknown") });
    }, 1000);
    const ask = setInterval(() => {
      void fetch(`/api/tvs/play-status?target=${encodeURIComponent(tv.id)}&key=${encodeURIComponent(key)}`)
        .then((r) => (r.ok ? (r.json() as Promise<{ state: string; error?: string; subtitles?: string }>) : null))
        .then((s) => {
          if (!s) return; // no answer this time: asked again in 5 s
          if (s.state === "pending") {
            // Plex fixing the title's subtitles first (a chosen file was gone): said, then the usual wait.
            if (live) setMsg({ id: tv.id, ok: true, text: s.subtitles === "fixing" ? t("watch.fixingSubs") : t("tvs.pending") });
            return;
          }
          if (s.state === "done") end({ ok: true, text: s.subtitles === "off" ? `${t("tvs.playing")} · ${t("watch.noSubsThisTime")}` : t("tvs.playing") });
          // (Replaced by a newer play on the same TV, or the same title asked again: not a failure, so it is said in grey.)
          else if (s.state === "failed") end({ ok: false, muted: s.error === "superseded" || s.error === "asked_again", text: t(`tvs.err.${s.error ?? "x"}`, { defaultValue: t("tvs.err.x") }) });
          // Core restarted meanwhile (it forgets), or another play replaced this one.
          else end({ ok: false, muted: true, text: t("tvs.pendingUnknown") });
        })
        .catch(() => {});
    }, 5000);
    return () => {
      live = false;
      clearInterval(clock);
      clearInterval(ask);
    };
  }, [follow]);
  useEffect(() => {
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    // A failed lookup is asked again every 5 s, so the buttons appear once Core answers again.
    const ask = () =>
      void loadTvs().then((l) => {
        if (!live) return;
        if (l) setTvs(l);
        else again = setTimeout(ask, 5000);
      });
    ask();
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, []);
  // The TVs known not to play this title's format (AV1) as it is. Asked once the TV list says such a TV exists;
  // no answer, or an answer that does not say: no line. It is only words: the play below is the same with and without.
  // `film4k`: a film whose picture Plex says is 4K (the line then speaks of a 4K film).
  const [av1, setAv1] = useState<{ tvs: string[]; film4k: boolean }>({ tvs: [], film4k: false });
  const someNo = check && tvs.some((tv) => tv.av1 === "no");
  const qKey = JSON.stringify(q ?? null);
  useEffect(() => {
    // Another title, or no TV to warn about any more: the line of the title before goes at once, not when (or if)
    // the new answer comes.
    setAv1({ tvs: [], film4k: false });
    if (!someNo) return;
    let live = true;
    void fetch("/api/tvs/play-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(playItem(itemKey, q)) })
      .then((r) => (r.ok ? (r.json() as Promise<{ av1?: boolean; other?: boolean; film4k?: boolean; tvs?: { tv: string; plays: string }[] }>) : null))
      .then((b) => {
        if (!live) return;
        const warn = b?.av1 === true && b.other === false && Array.isArray(b.tvs);
        setAv1({ tvs: warn ? b.tvs!.filter((x) => x.plays === "no").map((x) => x.tv) : [], film4k: warn && b.film4k === true });
      })
      // A check that failed says nothing: no line.
      .catch(() => live && setAv1({ tvs: [], film4k: false }));
    return () => {
      live = false;
    };
  }, [someNo, itemKey, qKey]);
  const [busy, setBusy] = useState(false);
  const play = async (tv: TvView, fromStart = false, tap?: TapFrom) => {
    if (busy) return; // one request at a time: a second tap would restart the movie
    setBusy(true);
    setFollow(null);
    setMsg({
      id: tv.id,
      ok: true,
      text: tv.open ? t("tvs.sending") : t("tvs.waking"),
    });
    // The tap that asked (Core logs it, plays it once, and refuses one over a minute old).
    const body = { target: tv.id, ...playItem(itemKey, q), ...(fromStart ? { fromStart: true } : {}), ...(tap ? { order: tapOrder(tap) } : {}) };
    // The buttons come back whatever happens: a lost answer (Core restarting, no connection) must not
    // leave them disabled on "Sending…" for good.
    let res: Response | null = null;
    let b: { error?: string; pending?: boolean; key?: string; undo?: unknown; subtitles?: string } = {};
    try {
      res = await fetch("/api/tvs/play", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).catch(() => null);
      b = (res ? await res.json().catch(() => ({})) : {}) ?? {};
      setMsg({
        id: tv.id,
        ok: !!res?.ok,
        // (Replaced by a newer play on the same TV, or the same title asked again: not a failure, so it is said in grey.)
        muted: !res?.ok && (b.error === "superseded" || b.error === "asked_again"),
        text: res?.ok
          ? b.pending && b.subtitles === "fixing"
            ? t("watch.fixingSubs")
            : b.subtitles === "off"
              ? `${t("tvs.sent")} · ${t("watch.noSubsThisTime")}`
              : t(b.pending ? "tvs.pending" : "tvs.sent")
          : // Away from home the tunnel answers with its own error page (5xx, no JSON) while Core
            // restarts: that is no answer from Core either, and the play may still have reached it.
            !res || (res.status >= 500 && !b.error)
            ? t("tvs.err.noAnswer")
            : t(`tvs.err.${b.error ?? "x"}`, { defaultValue: t("tvs.err.x") }),
      });
      // "Playing on <TV> · Undo" for 10 seconds (also while the TV is still turning on).
      if (res?.ok) offerUndo(b.undo, tv.name);
    } finally {
      setBusy(false);
    }
    // Only a confirmation that it was sent: gone after a few seconds (it is not a live "now playing").
    if (res?.ok && !b.pending) setTimeout(() => setMsg((m) => (m?.id === tv.id && m.ok ? null : m)), 5000);
    // Still turning on: the line stays, with a running count, until it is known how it ended.
    const key = b.key ?? itemKey;
    if (res?.ok && b.pending && key) setFollow({ tv, key, start: Date.now() });
    if (res?.ok) void loadTvs(true).then((l) => l && setTvs(l));
  };
  const usable = tvs.filter((tv) => tv.open || tv.paired);
  const lines = (
    <>
      {/* Before any tap: a quiet line for a TV known not to play this title's format as it is. The tap stays one tap. */}
      {usable
        .filter((tv) => av1.tvs.includes(tv.id))
        .map((tv) => (
          <span key={`av1-${tv.id}`} data-av1-warn className="text-muted basis-full text-xs">
            <Named text={t(av1.film4k ? "tvs.av1Warn4k" : "tvs.av1Warn", { name: NAME_MARK })} name={tv.name} />
          </span>
        ))}
      {/* On its own line under the buttons (it would squeeze them otherwise). */}
      {msg && usable.some((tv) => tv.id === msg.id) && (
        <span
          className={`basis-full text-xs ${msg.muted ? "text-muted" : msg.ok ? "text-green-400" : "text-red-400"}`}
        >
          📺 <bdi>{usable.find((tv) => tv.id === msg.id)!.name}</bdi>: {msg.text}
          {follow?.tv.id === msg.id && (
            <>
              {" "}
              <bdi dir="ltr" className="tabular-nums">({fmtElapsed(now - follow.start)})</bdi>
            </>
          )}
        </span>
      )}
    </>
  );
  return { usable, busy, play, lines };
}

/** The item as Core takes it for a play (and for the check before one): by its Plex key, or by the title's details. */
export const playItem = (itemKey?: string, q?: PlayQuery) => ({
  ...(itemKey ? { key: itemKey } : {}),
  ...(q
    ? {
        q: {
          ...q,
          tmdb: q.tmdb ? String(q.tmdb) : undefined,
          tvdb: q.tvdb ? String(q.tvdb) : undefined,
          imdb: q.imdb ?? undefined,
        },
      }
    : {}),
});

/** 0:45, 1:30 */
const fmtElapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
