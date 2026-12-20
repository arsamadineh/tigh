import type { CacheConfig } from '../types';

/**
 * Frequency-bounded ghost ledger used by the W-TinyLFU admission filter.
 * Evicted keys retain their access frequency for a bounded period so that
 * repeat-access items can be re-admitted when seen again.
 */
export class GhostLedger {
  private map: Map<string, number> = new Map();
  private order: string[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 2000) {
    this.maxSize = maxSize;
  }

  get(key: string): number | undefined {
    return this.map.get(key);
  }

  contains(key: string): boolean {
    return this.map.has(key);
  }

  record(key: string, freq = 1): void {
    this.set(key, (this.map.get(key) ?? 0) + freq);
  }

  set(key: string, freq: number): void {
    if (this.map.has(key)) {
      this.map.set(key, freq);
      return;
    }
    if (this.order.length >= this.maxSize) {
      const evict = this.order.shift();
      if (evict !== undefined) {
        this.map.delete(evict);
      }
    }
    this.map.set(key, freq);
    this.order.push(key);
  }

  delete(key: string): void {
    if (this.map.delete(key)) {
      const idx = this.order.indexOf(key);
      if (idx >= 0) this.order.splice(idx, 1);
    }
  }

  size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
    this.order = [];
  }
}

export interface CacheItemMeta {
  swr?: number;
  etag?: string;
  contentType?: string;
  status?: number;
  tags?: string[];
  /** Response headers replayed together with the cached body */
  headers?: Record<string, string>;
}

export interface CacheItem {
  value: Uint8Array;
  expiresAt: number;
  staleUntil: number;
  size: number;
  freq: number;
  etag?: string;
  contentType?: string;
  status?: number;
  tags?: string[];
  /** Response headers replayed together with the cached body */
  headers?: Record<string, string>;
}

/**
 * Prebuilt response cache with S3-FIFO queues, W-TinyLFU admission filter,
 * Stale-While-Revalidate (SWR) support, and O(1) Tag Invalidation.
 *
 * Stores pre-serialized Uint8Array fragments and pre-computed ETags so the
 * hot-path never calls JSON.stringify, JSON.parse, TextDecoder, or hash functions.
 */
export class PrebuiltCache {
  private readonly maxSize: number;
  private readonly defaultTTL: number;
  private readonly inMax: number;
  private readonly probationMax: number;
  private readonly mainMax: number;

  // S3-FIFO queues (insertion-ordered Maps)
  private readonly inQueue: Map<string, CacheItem> = new Map();
  private readonly probation: Map<string, CacheItem> = new Map();
  private readonly main: Map<string, CacheItem> = new Map();

  // O(1) Tag -> Keys index
  private readonly tagIndex: Map<string, Set<string>> = new Map();

  private ghost: GhostLedger;
  private readonly freq = new Map<string, number>();

  private stats = { hits: 0, misses: 0, staleHits: 0 };
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: Partial<CacheConfig> = {}) {
    const cfg: CacheConfig = {
      maxSize: 2000,
      defaultTTL: 60000,
      checkInterval: 30000,
      ...config,
    };
    this.maxSize = Math.max(4, cfg.maxSize);
    this.defaultTTL = cfg.defaultTTL;
    this.ghost = new GhostLedger(Math.min(2000, this.maxSize));

    // Queue ratios: in 25%, probation 25%, main 50%
    this.inMax = Math.max(1, Math.floor(this.maxSize * 0.25));
    this.probationMax = Math.max(1, Math.floor(this.maxSize * 0.25));
    this.mainMax = Math.max(1, this.maxSize - this.inMax - this.probationMax);

    if (cfg.checkInterval > 0) {
      this.cleanupTimer = setInterval(() => this.evictExpired(), cfg.checkInterval);
      if (typeof (this.cleanupTimer as any)?.unref === 'function') {
        (this.cleanupTimer as any).unref();
      }
    }
  }

  private indexTags(key: string, tags?: string[]): void {
    if (!tags || tags.length === 0) return;
    for (const tag of tags) {
      let set = this.tagIndex.get(tag);
      if (!set) {
        set = new Set();
        this.tagIndex.set(tag, set);
      }
      set.add(key);
    }
  }

  private removeTags(key: string, tags?: string[]): void {
    if (!tags || tags.length === 0) return;
    for (const tag of tags) {
      const set = this.tagIndex.get(tag);
      if (set) {
        set.delete(key);
        if (set.size === 0) this.tagIndex.delete(tag);
      }
    }
  }

  /**
   * Retrieves the full CacheItem entry and whether it is in its SWR window.
   * Zero decoding, zero allocation.
   */
  getEntry(key: string): { item: CacheItem; isStale: boolean } | null {
    const now = Date.now();

    // 1. Check main queue
    let item = this.main.get(key);
    if (item) {
      if (item.staleUntil <= now) {
        this.main.delete(key);
        this.freq.delete(key);
        this.removeTags(key, item.tags);
      } else {
        const isStale = item.expiresAt <= now;
        this.stats.hits++;
        if (isStale) this.stats.staleHits++;
        this.freq.set(key, (this.freq.get(key) || 0) + 1);
        return { item, isStale };
      }
    }

    // 2. Check probation queue (promote to main on hit)
    item = this.probation.get(key);
    if (item) {
      if (item.staleUntil <= now) {
        this.probation.delete(key);
        this.freq.delete(key);
        this.removeTags(key, item.tags);
      } else {
        const isStale = item.expiresAt <= now;
        this.stats.hits++;
        if (isStale) this.stats.staleHits++;
        this.freq.set(key, (this.freq.get(key) || 0) + 1);
        this.promoteToMain(key, item);
        return { item, isStale };
      }
    }

    // 3. Check inQueue
    item = this.inQueue.get(key);
    if (item) {
      if (item.staleUntil <= now) {
        this.inQueue.delete(key);
        this.freq.delete(key);
        this.removeTags(key, item.tags);
      } else {
        const isStale = item.expiresAt <= now;
        this.stats.hits++;
        if (isStale) this.stats.staleHits++;
        this.freq.set(key, (this.freq.get(key) || 0) + 1);
        return { item, isStale };
      }
    }

    this.stats.misses++;
    return null;
  }

  /**
   * Retrieves a pre-serialized fragment or null on miss. Zero parsing overhead.
   */
  get(key: string): Uint8Array | null {
    const entry = this.getEntry(key);
    if (!entry || entry.isStale) return null;
    return entry.item.value;
  }

  /**
   * Stores a pre-serialized fragment into the cache with optional metadata (SWR, ETag, Tags).
   */
  set(key: string, value: Uint8Array, ttl?: number, meta?: CacheItemMeta): void {
    const now = Date.now();
    const effectiveTTL = ttl ?? this.defaultTTL;
    const swrMs = meta?.swr ?? 0;
    const size = value.byteLength;
    const expiresAt = now + effectiveTTL;
    const staleUntil = expiresAt + swrMs;

    this.indexTags(key, meta?.tags);

    // Refresh if already present in main
    let item = this.main.get(key);
    if (item) {
      item.value = value;
      item.expiresAt = expiresAt;
      item.staleUntil = staleUntil;
      item.size = size;
      if (meta?.etag !== undefined) item.etag = meta.etag;
      if (meta?.contentType !== undefined) item.contentType = meta.contentType;
      if (meta?.status !== undefined) item.status = meta.status;
      if (meta?.tags !== undefined) item.tags = meta.tags;
      if (meta?.headers !== undefined) item.headers = meta.headers;
      this.freq.set(key, (this.freq.get(key) || 0) + 1);
      return;
    }

    // Refresh and promote if in probation
    item = this.probation.get(key);
    if (item) {
      this.promoteToMain(key, {
        value,
        expiresAt,
        staleUntil,
        size,
        freq: (this.freq.get(key) || 0) + 1,
        etag: meta?.etag ?? item.etag,
        contentType: meta?.contentType ?? item.contentType,
        status: meta?.status ?? item.status,
        tags: meta?.tags ?? item.tags,
        headers: meta?.headers ?? item.headers,
      });
      return;
    }

    // Refresh if in inQueue
    item = this.inQueue.get(key);
    if (item) {
      item.value = value;
      item.expiresAt = expiresAt;
      item.staleUntil = staleUntil;
      item.size = size;
      if (meta?.etag !== undefined) item.etag = meta.etag;
      if (meta?.contentType !== undefined) item.contentType = meta.contentType;
      if (meta?.status !== undefined) item.status = meta.status;
      if (meta?.tags !== undefined) item.tags = meta.tags;
      if (meta?.headers !== undefined) item.headers = meta.headers;
      this.freq.set(key, (this.freq.get(key) || 0) + 1);
      return;
    }

    // New entry
    const ghostFreq = this.ghost.get(key) ?? 0;
    const entry: CacheItem = {
      value,
      expiresAt,
      staleUntil,
      size,
      freq: Math.max(1, ghostFreq + 1),
      etag: meta?.etag,
      contentType: meta?.contentType,
      status: meta?.status,
      tags: meta?.tags,
      headers: meta?.headers,
    };

    this.admit(key, entry);
  }

  private admit(key: string, entry: CacheItem): void {
    // If inQueue is full, evict oldest to probation or filter
    if (this.inQueue.size >= this.inMax) {
      const nextEntry = this.inQueue.entries().next().value;
      if (nextEntry) {
        const [victimKey, victim] = nextEntry as [string, CacheItem];
        this.inQueue.delete(victimKey);
        this.ghost.set(victimKey, victim.freq);
        this.freq.delete(victimKey);

        if (this.probation.size >= this.probationMax) {
          // Probation full: TinyLFU admission filter
          const nextProbEntry = this.probation.entries().next().value;
          if (nextProbEntry) {
            const [probVictimKey, probVictim] = nextProbEntry as [string, CacheItem];
            this.probation.delete(probVictimKey);
            this.removeTags(probVictimKey, probVictim.tags);
            this.ghost.set(probVictimKey, probVictim.freq);
            this.freq.delete(probVictimKey);

            const candidateFreq = entry.freq;
            const victimFreq = this.ghost.get(probVictimKey) ?? probVictim.freq;

            if (candidateFreq >= victimFreq) {
              if (this.main.size >= this.mainMax) {
                const nextMainEntry = this.main.entries().next().value;
                if (nextMainEntry) {
                  const [mainVictimKey, mainVictim] = nextMainEntry as [string, CacheItem];
                  this.main.delete(mainVictimKey);
                  this.removeTags(mainVictimKey, mainVictim.tags);
                  this.ghost.set(mainVictimKey, mainVictim.freq);
                  this.freq.delete(mainVictimKey);
                }
              }
              this.main.set(key, entry);
              this.freq.set(key, entry.freq);
              return;
            } else {
              this.removeTags(victimKey, victim.tags);
            }
          }
        } else {
          this.probation.set(victimKey, victim);
        }
      }
    }

    this.inQueue.set(key, entry);
    this.freq.set(key, entry.freq);
  }

  private promoteToMain(key: string, item: CacheItem): void {
    this.probation.delete(key);
    if (this.main.size >= this.mainMax) {
      const nextMainEntry = this.main.entries().next().value;
      if (nextMainEntry) {
        const [mainVictimKey, mainVictim] = nextMainEntry as [string, CacheItem];
        this.main.delete(mainVictimKey);
        this.removeTags(mainVictimKey, mainVictim.tags);
        this.ghost.set(mainVictimKey, mainVictim.freq);
        this.freq.delete(mainVictimKey);
      }
    }
    this.main.set(key, item);
    this.freq.set(key, item.freq);
  }

  has(key: string): boolean {
    return this.get(key) !== null;
  }

  delete(key: string): boolean {
    const item =
      this.main.get(key) || this.probation.get(key) || this.inQueue.get(key);
    if (item) {
      this.removeTags(key, item.tags);
    }
    const deleted =
      this.main.delete(key) ||
      this.probation.delete(key) ||
      this.inQueue.delete(key);
    this.freq.delete(key);
    this.ghost.delete(key);
    return deleted;
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const map of [this.main, this.probation, this.inQueue]) {
      for (const [key, item] of map) {
        if (item.staleUntil <= now) {
          map.delete(key);
          this.removeTags(key, item.tags);
          this.freq.delete(key);
          this.ghost.set(key, item.freq);
        }
      }
    }
  }

  clear(): void {
    this.main.clear();
    this.probation.clear();
    this.inQueue.clear();
    this.tagIndex.clear();
    this.freq.clear();
    this.ghost.clear();
    this.stats = { hits: 0, misses: 0, staleHits: 0 };
  }

  size(): number {
    return this.main.size + this.probation.size + this.inQueue.size;
  }

  memoryBytes(): number {
    let total = 0;
    for (const item of this.main.values()) total += item.size;
    for (const item of this.probation.values()) total += item.size;
    for (const item of this.inQueue.values()) total += item.size;
    return total;
  }

  getStats() {
    const total = this.stats.hits + this.stats.misses;
    return {
      hits: this.stats.hits,
      misses: this.stats.misses,
      staleHits: this.stats.staleHits,
      hitRate: total > 0 ? this.stats.hits / total : 0,
      size: this.size(),
      memoryBytes: this.memoryBytes(),
    };
  }

  /**
   * O(1) / O(k) tag-based cache invalidation without regex scanning.
   */
  invalidateTag(tag: string): number {
    const keys = this.tagIndex.get(tag);
    if (!keys || keys.size === 0) return 0;
    let count = 0;
    for (const key of [...keys]) {
      if (this.delete(key)) count++;
    }
    this.tagIndex.delete(tag);
    return count;
  }

  invalidatePattern(pattern: string): number {
    // Fast-path exact match if no wildcard
    if (!pattern.includes('*')) {
      return this.delete(pattern) ? 1 : 0;
    }
    const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    let count = 0;
    for (const map of [this.main, this.probation, this.inQueue]) {
      for (const [key, item] of [...map.entries()]) {
        if (regex.test(key)) {
          map.delete(key);
          this.removeTags(key, item.tags);
          this.freq.delete(key);
          count++;
        }
      }
    }
    return count;
  }

  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.clear();
  }

  // Convenience helper for JSON serialization
  getJson<T = unknown>(key: string): T | null {
    const bytes = this.get(key);
    if (!bytes) return null;
    try {
      const text = new TextDecoder().decode(bytes);
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  setJson<T = unknown>(key: string, value: T, ttl?: number, meta?: CacheItemMeta): void {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const bytes = new TextEncoder().encode(text);
    this.set(key, bytes, ttl, meta);
  }
}

const inflightMap = new WeakMap<object, Map<string, Promise<Uint8Array>>>();

/**
 * Executes a factory function with single-flight request coalescing.
 * Concurrent callers requesting the same key share a single in-flight promise,
 * preventing cache stampedes.
 */
export async function withSingleFlight(
  cache: PrebuiltCache,
  key: string,
  factory: () => Promise<Uint8Array>,
  ttl?: number,
  meta?: CacheItemMeta,
  bypassCacheRead = false
): Promise<Uint8Array> {
  if (!bypassCacheRead) {
    const cached = cache.get(key);
    if (cached) return cached;
  }

  let inflight = inflightMap.get(cache);
  if (!inflight) {
    inflight = new Map<string, Promise<Uint8Array>>();
    inflightMap.set(cache, inflight);
  }

  const existing = inflight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const value = await factory();
      cache.set(key, value, ttl, meta);
      return value;
    } finally {
      inflight?.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}
