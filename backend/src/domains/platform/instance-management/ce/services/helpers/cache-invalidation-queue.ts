import type { QueueJobs, QueueName } from "@app/queue";

// Frozen names: older pods share this queue during a rolling deploy.
export const CacheInvalidationQueue = {
  name: "invalidate-cache" as QueueName.InvalidateCache,
  job: "invalidate-cache" as QueueJobs.InvalidateCache
};
