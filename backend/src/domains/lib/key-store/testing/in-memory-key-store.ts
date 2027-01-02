import { TDomainKeyStore } from "../key-store";

type TEntry = { value: string; expiresAt: number };

// Mimics Redis for the calls we make: TTL in seconds, expiry on read, NX.
export class InMemoryKeyStore implements TDomainKeyStore {
  private readonly entries = new Map<string, TEntry>();

  // Postgres counters (pgIncrementBy), they never expire here.
  private readonly counters = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private read(key: string): string | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  private static key(key: string, prefix?: string) {
    return prefix ? `${prefix}:${key}` : key;
  }

  getItem = async (key: string, prefix?: string) => this.read(InMemoryKeyStore.key(key, prefix));

  getItems = async (keys: string[], prefix?: string) => keys.map((key) => this.read(InMemoryKeyStore.key(key, prefix)));

  getItemPrimary = async (key: string, prefix?: string) => this.read(InMemoryKeyStore.key(key, prefix));

  getItemsPrimary = async (keys: string[], prefix?: string) =>
    keys.map((key) => this.read(InMemoryKeyStore.key(key, prefix)));

  // Redis TTL: -2 for a missing key, -1 for a key with no expiry, else whole seconds left.
  ttl = async (key: string) => {
    if (this.read(key) === null) return -2;
    const { expiresAt } = this.entries.get(key) as TEntry;
    if (expiresAt === Infinity) return -1;
    return Math.ceil((expiresAt - this.now()) / 1000);
  };

  // SET without EX clears any TTL the key had.
  setItem = async (key: string, value: string | number | Buffer, prefix?: string): Promise<"OK"> => {
    this.entries.set(InMemoryKeyStore.key(key, prefix), { value: String(value), expiresAt: Infinity });
    return "OK";
  };

  setExpiry = async (key: string, expiryInSeconds: number): Promise<number> => {
    const entry = this.read(key) === null ? undefined : this.entries.get(key);
    if (!entry) return 0;
    this.entries.set(key, { ...entry, expiresAt: this.now() + expiryInSeconds * 1000 });
    return 1;
  };

  setItemWithExpiry = async (
    key: string,
    expiryInSeconds: number | string,
    value: string | number | Buffer,
    prefix?: string
  ): Promise<"OK"> => {
    this.entries.set(InMemoryKeyStore.key(key, prefix), {
      value: String(value),
      expiresAt: this.now() + Number(expiryInSeconds) * 1000
    });
    return "OK";
  };

  setItemWithExpiryNX = async (
    key: string,
    expiryInSeconds: number | string,
    value: string | number | Buffer,
    prefix?: string
  ): Promise<"OK" | null> => {
    if (this.read(InMemoryKeyStore.key(key, prefix)) !== null) return null;
    return this.setItemWithExpiry(key, expiryInSeconds, value, prefix);
  };

  deleteItem = async (key: string) => (this.entries.delete(key) ? 1 : 0);

  deleteItemIfValue = async (key: string, value: string) => {
    if (this.read(key) !== value) return false;
    return this.entries.delete(key);
  };

  deleteItemsByKeyIn = async (keys: string[]) => {
    let deleted = 0;
    keys.forEach((key) => {
      if (this.read(key) !== null && this.entries.delete(key)) deleted += 1;
    });
    return deleted;
  };

  // INCRBY keeps the key's TTL, and creates a missing key with none.
  incrementBy = async (key: string, value: number) => {
    const next = Number(this.read(key) ?? 0) + value;
    this.entries.set(key, { value: String(next), expiresAt: this.entries.get(key)?.expiresAt ?? Infinity });
    return next;
  };

  // Deletes the key instead of taking it to zero or below, like the Redis script.
  decrementByOrDelete = async (key: string) => {
    const current = Number(this.read(key) ?? 0);
    if (current <= 1) {
      this.entries.delete(key);
      return 0;
    }
    const expiresAt = this.entries.get(key)?.expiresAt ?? Infinity;
    this.entries.set(key, { value: String(current - 1), expiresAt });
    return current - 1;
  };

  // Leaves a missing key missing and returns null; otherwise DECR, which keeps the TTL and may go below zero.
  decrementIfExists = async (key: string): Promise<number | null> => {
    const current = this.read(key);
    if (current === null) return null;
    const next = Number(current) - 1;
    this.entries.set(key, { value: String(next), expiresAt: (this.entries.get(key) as TEntry).expiresAt });
    return next;
  };

  // A missing key starts at 1 + seed, like the Lua script rebasing a fresh INCR. The TTL is reset on every call.
  incrementSeededWithExpiry = async (key: string, seed: number, expiryInSeconds: number): Promise<number> => {
    const current = this.read(key);
    const next = current === null ? 1 + seed : Number(current) + 1;
    await this.setItemWithExpiry(key, expiryInSeconds, next);
    return next;
  };

  // The item gets its own TTL; an indexed member is scored by the same deadline. Members whose deadline has passed
  // are pruned on every write, an empty index is dropped, and the index TTL only ever grows, like the Lua script.
  setIndexedItemWithExpiry = async ({
    indexKey,
    member,
    itemKey,
    value,
    expiryInSeconds,
    indexed
  }: {
    indexKey: string;
    member: string;
    itemKey: string;
    value: string;
    expiryInSeconds: number;
    indexed: boolean;
  }): Promise<void> => {
    const now = this.now();
    await this.setItemWithExpiry(itemKey, expiryInSeconds, value);
    const index = this.liveIndex(indexKey);
    if (indexed) index.set(member, now + expiryInSeconds * 1000);
    else index.delete(member);
    [...index.entries()].forEach(([name, score]) => {
      if (score <= now) index.delete(name);
    });
    if (index.size === 0) {
      this.sortedSets.delete(indexKey);
      this.entries.delete(indexKey);
      return;
    }
    this.sortedSets.set(indexKey, index);
    const currentExpiry = this.entries.get(indexKey)?.expiresAt;
    const wanted = now + expiryInSeconds * 1000;
    if (currentExpiry === undefined || currentExpiry < wanted) {
      this.entries.set(indexKey, { value: "zset", expiresAt: wanted });
    }
  };

  deleteIndexedItems = async ({
    indexKey,
    members,
    itemKeys
  }: {
    indexKey: string;
    members: string[];
    itemKeys: string[];
  }): Promise<void> => {
    if (!members.length && !itemKeys.length) return;
    const index = this.liveIndex(indexKey);
    members.forEach((member) => index.delete(member));
    itemKeys.forEach((itemKey) => this.entries.delete(itemKey));
    if (index.size === 0) {
      this.sortedSets.delete(indexKey);
      this.entries.delete(indexKey);
    }
  };

  // ZRANGEBYSCORE: inclusive bounds, "-inf" and "+inf" accepted, members in score order.
  sortedSetRangeByScore = async (key: string, min: string | number, max: string | number): Promise<string[]> => {
    const lower = InMemoryKeyStore.score(min);
    const upper = InMemoryKeyStore.score(max);
    return [...this.liveIndex(key).entries()]
      .filter(([, score]) => score >= lower && score <= upper)
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
  };

  sortedSetMembersPrimary = async (key: string): Promise<string[]> =>
    [...this.liveIndex(key).entries()].sort((a, b) => a[1] - b[1]).map(([member]) => member);

  // Picks the lowest base plus reserved count, ties to the first, and increments it. The expiry is set only on the
  // first increment. Returns the 1-based index, or 0 when no keys were given.
  claimLeastLoaded = async (keys: string[], baseOccupancies: number[], expiryInSeconds: number) => {
    if (keys.length === 0) return 0;
    if (keys.length !== baseOccupancies.length) {
      throw new Error("claimLeastLoaded: baseOccupancies must have one entry per key");
    }
    let bestIdx = 0;
    let bestTotal: number | undefined;
    keys.forEach((key, i) => {
      const total = baseOccupancies[i] + Number(this.read(key) ?? 0);
      if (bestTotal === undefined || total < bestTotal) {
        bestTotal = total;
        bestIdx = i;
      }
    });
    const key = keys[bestIdx];
    const current = Number(this.read(key) ?? 0);
    const expiresAt =
      current === 0 ? this.now() + expiryInSeconds * 1000 : (this.entries.get(key)?.expiresAt ?? Infinity);
    this.entries.set(key, { value: String(current + 1), expiresAt });
    return bestIdx + 1;
  };

  incrementByAndRefreshExpiryIfUnderLimit = async (key: string, limit: number, expiryInSeconds: number) => {
    const next = Number(this.read(key) ?? 0) + 1;
    if (next > limit) return -1;
    await this.setItemWithExpiry(key, expiryInSeconds, next);
    return next;
  };

  // The expiry is set only when the key has none, so it counts from the first write.
  incrementByIfUnderLimitWithFixedExpiry = async (
    key: string,
    value: number,
    limit: number,
    expiryInSeconds: number
  ) => {
    const current = Number(this.read(key) ?? 0);
    if (current + value > limit) return -1;
    const expiresAt = this.entries.get(key)?.expiresAt ?? this.now() + expiryInSeconds * 1000;
    this.entries.set(key, { value: String(current + value), expiresAt });
    return current + value;
  };

  // An exact set stands in for the HyperLogLog; the TTL rolls forward on every probe like the Redis script.
  probeDistinctMember = async (key: string, member: string, expiryInSeconds: number) => {
    if (this.read(key) === null) this.distinctMembers.delete(key);
    const members = this.distinctMembers.get(key) ?? new Set<string>();
    const isNew = !members.has(member);
    members.add(member);
    this.distinctMembers.set(key, members);
    await this.setItemWithExpiry(key, expiryInSeconds, "hll");
    return isNew;
  };

  incrementByWithExpiry = async (key: string, value: number, expiryInSeconds: number): Promise<number> => {
    const next = Number(this.read(key) ?? 0) + value;
    await this.setItemWithExpiry(key, expiryInSeconds, next);
    return next;
  };

  pgIncrementBy = async (key: string, { incr = 1 }: { incr?: number; expiry?: string; tx?: unknown }) => {
    const next = (this.counters.get(key) ?? 0) + incr;
    this.counters.set(key, next);
    return next;
  };

  pgGetIntItem = async (key: string, prefix?: string) => this.counters.get(InMemoryKeyStore.key(key, prefix));

  // Ids are "<ms>-<seq>": two entries added in the same millisecond differ in the sequence, like XADD with "*".
  streamAdd = async (
    key: string,
    _id: string,
    fieldValue: Record<string, string>,
    maxLen = 1_000_000,
    expiryInSeconds?: number
  ): Promise<string | null> => {
    const stream = this.liveStream(key);
    const last = stream.length ? InMemoryKeyStore.parseStreamId(stream[stream.length - 1][0]) : null;
    const ms = Math.max(this.now(), last?.ms ?? 0);
    const id = `${ms}-${last && last.ms === ms ? last.seq + 1 : 0}`;
    stream.push([id, Object.entries(fieldValue).flat()]);
    this.saveStream(key, stream.slice(-maxLen));
    if (expiryInSeconds) await this.setExpiry(key, expiryInSeconds);
    return id;
  };

  // XRANGE: "-" and "+" are the ends of the stream, and "(" excludes the id it prefixes.
  streamRange = async (key: string, start: string, end: string, count?: number): Promise<[string, string[]][]> => {
    const inRange = this.liveStream(key).filter(([id]) => {
      const isAfterStart =
        start === "-" ||
        (start.startsWith("(")
          ? InMemoryKeyStore.compareStreamIds(id, start.slice(1)) > 0
          : InMemoryKeyStore.compareStreamIds(id, start) >= 0);
      const isBeforeEnd = end === "+" || InMemoryKeyStore.compareStreamIds(id, end) <= 0;
      return isAfterStart && isBeforeEnd;
    });
    return count ? inRange.slice(0, count) : inRange;
  };

  streamLength = async (key: string): Promise<number> => this.liveStream(key).length;

  streamCollect = async (key: string, batchSize: number, maxEntries: number) => {
    const all = this.liveStream(key);
    const limit = Math.min(maxEntries, Math.ceil(maxEntries / batchSize) * batchSize);
    const entries = all.slice(0, limit);
    return { entries, lastId: entries.length ? entries[entries.length - 1][0] : null };
  };

  // MINID trimming: inclusive drops minId itself too.
  streamTrim = async (key: string, minId: string, inclusive = false): Promise<number> => {
    const all = this.liveStream(key);
    const kept = all.filter(([id]) => {
      const order = InMemoryKeyStore.compareStreamIds(id, minId);
      return inclusive ? order > 0 : order >= 0;
    });
    if (all.length) this.saveStream(key, kept);
    return all.length - kept.length;
  };

  // A lock held elsewhere refuses at once, like a redlock acquire with retryCount 0.
  acquireLock = async (resources: string[]) => {
    const held = resources.filter((resource) => this.locks.has(resource));
    if (held.length) throw new Error(`lock held: ${held.join(",")}`);
    resources.forEach((resource) => this.locks.add(resource));
    return {
      release: async () => {
        resources.forEach((resource) => this.locks.delete(resource));
        return { attempts: [], start: 0 } as never;
      }
    };
  };

  // The stream's own TTL lives in `entries` under the same key, like a sorted set's.
  private readonly streams = new Map<string, [string, string[]][]>();

  private readonly locks = new Set<string>();

  private readonly distinctMembers = new Map<string, Set<string>>();

  // Sorted sets, member to score. The set's own TTL lives in `entries` under the same key.
  private readonly sortedSets = new Map<string, Map<string, number>>();

  private liveIndex(key: string): Map<string, number> {
    if (this.read(key) === null) this.sortedSets.delete(key);
    return this.sortedSets.get(key) ?? new Map<string, number>();
  }

  private static score(bound: string | number): number {
    if (bound === "+inf") return Infinity;
    if (bound === "-inf") return -Infinity;
    return Number(bound);
  }

  private liveStream(key: string): [string, string[]][] {
    if (this.read(key) === null) this.streams.delete(key);
    return this.streams.get(key) ?? [];
  }

  private saveStream(key: string, stream: [string, string[]][]) {
    this.streams.set(key, stream);
    this.entries.set(key, { value: "stream", expiresAt: this.entries.get(key)?.expiresAt ?? Infinity });
  }

  private static parseStreamId(id: string): { ms: number; seq: number } {
    const [ms, seq = "0"] = id.split("-");
    return { ms: Number(ms), seq: Number(seq) };
  }

  private static compareStreamIds(a: string, b: string): number {
    const left = InMemoryKeyStore.parseStreamId(a);
    const right = InMemoryKeyStore.parseStreamId(b);
    return left.ms - right.ms || left.seq - right.seq;
  }
}
