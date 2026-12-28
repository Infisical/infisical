// Entries hold the in-flight promise so concurrent callers on a cold entry coalesce onto one fetch.
// Rejections are dropped rather than cached, or a 5-second provider blip becomes 10 minutes of them. A
// full cache is cleared wholesale: the bound caps memory, it is not a real LRU.
export class TtlCache<T> {
  private readonly entries = new Map<string, { value: Promise<T>; expiresAt: number }>();

  constructor(private readonly options: { ttlMs: number; maxEntries: number }) {}

  getOrCreate(key: string, create: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) return cached.value;

    if (this.entries.size >= this.options.maxEntries) this.entries.clear();

    const value = create();
    this.entries.set(key, { value, expiresAt: now + this.options.ttlMs });

    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });

    return value;
  }
}
