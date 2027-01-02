/* eslint-disable max-classes-per-file */
/* eslint-disable class-methods-use-this */
import { PostHog } from "posthog-node";

import type {
  TCapturedEvent,
  TOrgGroupProperties,
  TProductAnalyticsClient,
  TProductAnalyticsClientFactory
} from "../../services/dependencies";

type TPostHogOptions = NonNullable<ConstructorParameters<typeof PostHog>[1]>;

const RANGE_BATCH_SIZE = 1_000;
// The SDK evicts the oldest queued message once full, so this has to hold a whole range: at most one event per
// collected entry (RANGE_MAX_ENTRIES), plus one group update per org.
const RANGE_MAX_QUEUE_SIZE = 100_000;

export class PostHogClient implements TProductAnalyticsClient {
  constructor(private readonly postHog: PostHog) {}

  capture({ organizationId, ...event }: TCapturedEvent): void {
    this.postHog.capture({ ...event, ...(organizationId ? { groups: { organization: organizationId } } : {}) });
  }

  identify(person: { distinctId: string; properties: Record<string, unknown> }): void {
    this.postHog.identify(person);
  }

  setGroupProperties({ organizationId, ...group }: TOrgGroupProperties & { distinctId?: string }): void {
    this.postHog.groupIdentify({ groupType: "organization", groupKey: organizationId, ...group });
  }

  async flush(): Promise<void> {
    // The SDK queues a capture from a promise chain, so a flush in the same tick finds nothing and still resolves.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await this.postHog.flush();
  }

  onError(listener: (error: unknown) => void): () => void {
    return this.postHog.on("error", listener);
  }

  // Mirrors the SDK's own isPostHogFetchRetryableError. A network error carries no status.
  isPermanentRefusal(error: unknown): boolean {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
  }

  async shutdown(): Promise<void> {
    await this.postHog.shutdown();
  }
}

export class PostHogClientFactory implements TProductAnalyticsClientFactory {
  constructor(private readonly config: { apiKey: string; host: string }) {}

  createShared(): TProductAnalyticsClient {
    return this.create();
  }

  // flushInterval 0 leaves no timer behind, so the client can be dropped once its range is done. flushAt has to match
  // maxBatchSize: the SDK raises maxBatchSize to flushAt, and a larger one means a single huge request.
  createForRange(): TProductAnalyticsClient {
    return this.create({
      flushAt: RANGE_BATCH_SIZE,
      flushInterval: 0,
      maxBatchSize: RANGE_BATCH_SIZE,
      maxQueueSize: RANGE_MAX_QUEUE_SIZE
    });
  }

  createForGroupBatches(maxBatchSize: number): TProductAnalyticsClient {
    return this.create({ flushAt: maxBatchSize + 1, maxQueueSize: maxBatchSize + 1, flushInterval: 0 });
  }

  createImmediate(): TProductAnalyticsClient {
    return this.create({ flushAt: 1, flushInterval: 0 });
  }

  private create(options: TPostHogOptions = {}): TProductAnalyticsClient {
    return new PostHogClient(new PostHog(this.config.apiKey, { host: this.config.host, ...options }));
  }
}
