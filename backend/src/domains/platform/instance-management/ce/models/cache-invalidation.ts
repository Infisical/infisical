import { RuleViolationError } from "@app/domains/lib/errors";

export enum CacheType {
  ALL = "all",
  SECRETS = "secrets"
}

const CACHE_TYPES: readonly string[] = Object.values(CacheType);

// One clearing of the instance's caches, as an instance admin asks for it.
export class CacheInvalidation {
  private constructor(private readonly cacheType: CacheType) {}

  static create(type: string): CacheInvalidation {
    if (!CACHE_TYPES.includes(type)) {
      throw new RuleViolationError({ message: `Unknown cache type '${type}'` });
    }
    return new CacheInvalidation(type as CacheType);
  }

  get type(): CacheType {
    return this.cacheType;
  }

  // One job per type at a time: asking again while one is queued adds nothing.
  get jobId(): string {
    return `invalidate-cache-${this.cacheType}`;
  }

  clearsSecrets(): boolean {
    return this.cacheType === CacheType.ALL || this.cacheType === CacheType.SECRETS;
  }
}
