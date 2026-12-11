import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, type Rules } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { GENRES, NETWORKS } from '../genres.ts';
import { LANGUAGE_GROUPS, groupOn, toggleGroup } from '../languages.ts';

export default function RulesEditor({ initial, onSaved }: { initial: Rules; onSaved: (r: Rules) => void }) {
  const { t, i18n } = useTranslation();
  const [rules, setRules] = useState<Rules>(initial);
  // The rules the draft started from: a save is refused when they were changed elsewhere meanwhile.
  const [base, setBase] = useState<Rules>(initial);
  const [saved, setSaved] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const status = usePoll(api.discoveryStatus, 5000);
  const lang = i18n.language === 'he' ? 'he' : 'en';

  const set = <K extends keyof Rules>(kind: K, patch: Partial<Rules[K]>) => {
    setSaved(false);
    setRules((r) => ({ ...r, [kind]: { ...r[kind], ...patch } }));
  };
  const toggle = (list: number[], id: number) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  const save = async () => {
    setNote(null);
    try {
      const r = await api.saveRules(rules, base);
      setBase(r);
      onSaved(r);
      setSaved(true);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'rules_changed')) {
        setNote(t('rules.saveFailed'));
        return;
      }
      // Changed on another device since this page loaded: show those rules, nothing was saved.
      const fresh = await api.settings().catch(() => null);
      if (fresh) {
        setRules(fresh.rules);
        setBase(fresh.rules);
        onSaved(fresh.rules);
      }
      setNote(t('rules.changedElsewhere'));
    }
  };

  const input = 'bg-bg border-line w-24 rounded-lg border px-2 py-1 text-center';
  const chip = (on: boolean) => `rounded-full border px-3 py-1 text-xs ${on ? 'border-accent bg-accent/15 text-accent' : 'border-line text-muted'}`;
  const s = status.data;

  return (
    <div className="space-y-6">
      {(['movies', 'tv'] as const).map((kind) => {
        const r = rules[kind];
        const genreKind = kind === 'movies' ? 'movie' : 'tv';
        return (
          <div key={kind} className="bg-panel border-line space-y-4 rounded-xl border p-4">
            <div className="flex items-center justify-between">
              <h3 className="font-medium">{t(`rules.${kind}`)}</h3>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={r.enabled} onChange={(e) => set(kind, { enabled: e.target.checked })} />
                {t('rules.enabled')}
              </label>
            </div>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2">
                {t('rules.minRating')}
                <input type="number" step="0.1" min="0" max="10" className={input} value={r.minImdbRating} onChange={(e) => set(kind, { minImdbRating: Number(e.target.value) })} />
              </label>
              <label className="flex items-center gap-2">
                {t('rules.minVotes')}
                <input type="number" step="100" min="0" className={input} value={r.minImdbVotes} onChange={(e) => set(kind, { minImdbVotes: Number(e.target.value) })} />
              </label>
              <label className="flex items-center gap-2">
                {t('rules.lookback')}
                <input type="number" min="7" max="365" className={input} value={r.lookbackDays} onChange={(e) => set(kind, { lookbackDays: Number(e.target.value) })} />
              </label>
            </div>
            <div>
              <div className="text-muted mb-2 text-sm">{t('rules.excluded')}</div>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(GENRES)
                  .filter(([, g]) => g.kinds.includes(genreKind))
                  .map(([id, g]) => (
                    <button key={id} className={chip(r.excludedGenres.includes(Number(id)))} onClick={() => set(kind, { excludedGenres: toggle(r.excludedGenres, Number(id)) })}>
                      {g[lang]}
                    </button>
                  ))}
              </div>
            </div>
            <div>
              <div className="text-muted mb-2 text-sm">{t('rules.languages')}</div>
              <div className="flex flex-wrap gap-1.5">
                {LANGUAGE_GROUPS.map((g) => (
                  // A Core from before the rule answers without the list: every chip off, and none can be
                  // tapped, so the page sends nothing that Core would keep without acting on it.
                  <button
                    key={g.en}
                    disabled={!r.excludedLanguages}
                    className={`${chip(groupOn(r.excludedLanguages ?? [], g))} disabled:opacity-50`}
                    onClick={() => r.excludedLanguages && set(kind, { excludedLanguages: toggleGroup(r.excludedLanguages, g) })}
                  >
                    {g[lang]}
                  </button>
                ))}
              </div>
            </div>
            {kind === 'tv' && (
              <div>
                <div className="text-muted mb-2 text-sm">{t('rules.networks')}</div>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(NETWORKS).map(([id, name]) => (
                    <button key={id} dir="ltr" className={chip(rules.tv.networks.includes(Number(id)))} onClick={() => set('tv', { networks: toggle(rules.tv.networks, Number(id)) })}>
                      {name}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })}

      <button className="bg-accent rounded-lg px-5 py-2 font-medium text-black" onClick={save}>
        {saved ? `✓ ${t('rules.saved')}` : t('rules.save')}
      </button>
      {note && <p className="text-sm text-amber-300">{note}</p>}

      {/* Running discovery is separate from saving: secondary actions next to its status. */}
      <div className="border-line space-y-2 border-t pt-4">
        {s && (
          <p className="text-muted text-sm">
            {s.running
              ? t('rules.running')
              : t('rules.lastRun', { when: s.lastRun ? new Date(s.lastRun).toLocaleString(i18n.language) : t('rules.never') })}
            {!s.running && s.lastResult ? ` · ${t('rules.result', s.lastResult)}` : ''}
            {!s.running && s.lastError ? <span className="text-red-400"> · {s.lastError}</span> : null}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button className="border-line rounded-lg border px-4 py-1.5 text-sm disabled:opacity-50" disabled={s?.running} onClick={() => api.runDiscovery().then(status.reload)}>
            {t('rules.runNow')}
          </button>
          <button className="text-muted text-sm underline disabled:opacity-50" disabled={s?.running} onClick={() => api.runDiscovery(365).then(status.reload)}>
            {t('rules.backfill')}
          </button>
        </div>
      </div>
    </div>
  );
}
