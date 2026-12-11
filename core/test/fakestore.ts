/**
 * A stand-in for the stored state, of the real kind (discovery/candidates.ts `StateStore`): a class whose `get` and
 * `set` need their own store. Handed on by themselves (`store.get` as a value, `{ get } = store`) they throw, as the
 * real ones do; a store made of two loose functions hid exactly that (0.9.409). Values are kept as JSON, as the real
 * store keeps them: what is read is a copy, and a value that cannot be saved (a function, a cycle) fails here too.
 */
export class FakeStore {
  #mem = new Map<string, string>();
  constructor(init: Record<string, unknown> = {}) {
    for (const [k, v] of Object.entries(init)) this.set(k, v);
  }
  get<T>(key: string): T | null {
    const v = this.#mem.get(key);
    return v === undefined ? null : (JSON.parse(v) as T);
  }
  set(key: string, value: unknown): void {
    this.#mem.set(key, JSON.stringify(value ?? null));
  }
  /** Every key written, for a test that asks what was touched. */
  keys(): string[] {
    return [...this.#mem.keys()];
  }
}
