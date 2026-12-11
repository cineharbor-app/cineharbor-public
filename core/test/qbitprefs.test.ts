import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAIN_PATH, keepDataInPlace, prefsBroken, prefsWords } from '../src/engines/qbitprefs.ts';

/** qBittorrent with its preferences and categories; every call written down in order. `refuse`: keys it will not take. */
function qbit(o: { prefs?: Record<string, unknown>; cats?: Record<string, { savePath?: string }>; refuse?: string[]; readFails?: boolean; catsFail?: boolean } = {}) {
  const w = { prefs: { ...(o.prefs ?? { auto_tmm_enabled: false, torrent_changed_tmm_enabled: true, category_changed_tmm_enabled: true, save_path_changed_tmm_enabled: true, use_category_paths_in_manual_mode: false }) }, cats: { ...(o.cats ?? {}) }, calls: [] as string[] };
  return {
    w,
    q: {
      setPreferences: async (p: Record<string, unknown>) => {
        w.calls.push(`set ${Object.keys(p).sort().join(',')}`);
        for (const [k, v] of Object.entries(p)) if (!o.refuse?.includes(k)) w.prefs[k] = v;
      },
      preferences: async () => {
        w.calls.push('read');
        if (o.readFails) throw new Error('timeout');
        return { ...w.prefs };
      },
      categories: async () => {
        if (o.catsFail) throw new Error('timeout');
        return structuredClone(w.cats);
      },
      createCategory: async (c: string, p: string) => {
        w.calls.push(`create ${c} ${p}`);
        w.cats[c] = { savePath: p };
      },
      editCategory: async (c: string, p: string) => {
        w.calls.push(`edit ${c} ${p}`);
        w.cats[c] = { savePath: p };
      },
    },
  };
}

test('the three triggers are set and read back before any category path changes; a read-back that differs changes nothing else', async () => {
  const ok = qbit({ cats: { tv: { savePath: '' }, movies: { savePath: '' } } });
  const out = await keepDataInPlace(ok.q, () => {});
  assert.deepEqual(ok.w.calls, ['set category_changed_tmm_enabled,save_path_changed_tmm_enabled,torrent_changed_tmm_enabled', 'read', `edit tv ${MAIN_PATH}`, `edit movies ${MAIN_PATH}`, 'set auto_tmm_enabled,use_category_paths_in_manual_mode', 'read']);
  assert.equal(out.triggers, 'set');
  assert.equal(out.manual, 'set');
  assert.deepEqual(prefsBroken(out), []);
  // qBittorrent keeps one trigger on: no category is touched, automatic management is not changed.
  const bad = qbit({ cats: { tv: { savePath: '' } }, refuse: ['save_path_changed_tmm_enabled'] });
  const b = await keepDataInPlace(bad.q, () => {});
  assert.deepEqual(bad.w.calls, ['set category_changed_tmm_enabled,save_path_changed_tmm_enabled,torrent_changed_tmm_enabled', 'read']);
  assert.deepEqual([b.triggers, b.wrong], ['differs', ['save_path_changed_tmm_enabled']]);
  assert.match(prefsBroken(b)[0], /not as set: the three triggers differs \(save_path_changed_tmm_enabled\); nothing else changed/);
});

test("Main's categories get their explicit path only when they have none", async () => {
  const x = qbit({ cats: { tv: { savePath: '/data/Elsewhere' }, movies: { savePath: `${MAIN_PATH}/` } } });
  const out = await keepDataInPlace(x.q, () => {});
  assert.deepEqual(out.categories, { tv: 'kept another', movies: 'had it' });
  assert.ok(!x.w.calls.some((c) => c.startsWith('edit') || c.startsWith('create')), 'nothing changed');
  // Missing altogether: made with the path.
  const y = qbit({ cats: {} });
  assert.deepEqual((await keepDataInPlace(y.q, () => {})).categories, { tv: 'given', movies: 'given' });
  assert.deepEqual(y.w.cats, { tv: { savePath: MAIN_PATH }, movies: { savePath: MAIN_PATH } });
  assert.match(prefsWords(null), /not set yet/);
});

test('a preference read that fails is not known, never right', async () => {
  const x = qbit({ readFails: true, cats: { tv: { savePath: '' } } });
  const out = await keepDataInPlace(x.q, () => {});
  assert.equal(out.triggers, 'not known');
  assert.ok(!x.w.calls.some((c) => c.startsWith('edit')), 'no category changed on a read that failed');
  assert.equal(prefsBroken(out).length, 1);
  const c = qbit({ catsFail: true });
  const o2 = await keepDataInPlace(c.q, () => {});
  assert.deepEqual(o2.categories, { tv: 'not known', movies: 'not known' });
  assert.equal(prefsBroken(o2).length, 1, 'categories not read: not known, marked');
});
