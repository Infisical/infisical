import type { QueueJobs, QueueName } from "@app/queue";

// The names stay as they were: pods of the previous release share the queue during a rolling deploy.
export const CacheInvalidationQueue = {
  name: "invalidate-cache" as QueueName.InvalidateCache,
  job: "invalidate-cache" as QueueJobs.InvalidateCache
};
