// Reached through a path the alias does not match, so this resolves to the real module.
import * as RealSecretClassificationQueue from "../../src/ee/services/secret-classification/secret-classification-queue";

// Wraps the real secret classification queue so a spec can run the flush on demand instead of waiting a
// minute for the cron. Wired up by test.alias in vitest.e2e.config.mts; nothing under src/ references this file.
//
// The job is real: it registers with the server's cron as usual, and the handle below is the very handler the
// cron would call.
//
// The handle hangs off globalThis for the reason given in aws-iam-user-secret-rotation-fns.ts.
const globalScope = globalThis as typeof globalThis & {
  infisicalSecretClassificationFlush?: () => Promise<void>;
};

export const secretClassificationQueueServiceFactory: typeof RealSecretClassificationQueue.secretClassificationQueueServiceFactory =
  (deps) =>
    RealSecretClassificationQueue.secretClassificationQueueServiceFactory({
      ...deps,
      cronJob: {
        ...deps.cronJob,
        register: (entry) => {
          // The shared test server boots first. A spec that boots and closes a second server of its own
          // (eg api-run-modes.spec.ts) must not take the handle, or later specs would drive that closed server.
          globalScope.infisicalSecretClassificationFlush ??= entry.handler;
          return deps.cronJob.register(entry);
        }
      }
    });

export const flushSecretClassifications = async () => {
  const handler = globalScope.infisicalSecretClassificationFlush;
  if (!handler) throw new Error("The test server has not wired the secret classification flush yet");
  await handler();
};
