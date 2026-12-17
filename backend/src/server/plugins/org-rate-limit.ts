import fp from "fastify-plugin";

import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { RateLimitError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

const WINDOW_IN_SECONDS = 60;
const FAILURE_LOG_INTERVAL_MS = 10_000;

type TOrgRateLimitOptions = {
  keyStore: Pick<TKeyStoreFactory, "incrementByWithFixedExpiry" | "ttl">;
};

// The org-wide ceiling: route limits count per actor, so this caps what one organization can send across all of its
// actors and routes. Counted per root organization, because sub-organizations run on their root's plan. A plan without
// an org limit (orgLimit null) is never counted. Runs after injectRateLimits, which sets req.rateLimits.
export const orgRateLimit = fp<TOrgRateLimitOptions>(async (server, { keyStore }) => {
  // Same gate as every other limiter: @fastify/rate-limit is only registered on Infisical Cloud.
  if (!server.hasDecorator("createRateLimit")) return;

  let lastFailureLogAt = 0;

  server.addHook("onRequest", async (req, reply) => {
    const orgLimit = req.rateLimits?.orgLimit;
    const rootOrgId = req.actor?.rootOrgId;
    if (orgLimit === null || orgLimit === undefined || !rootOrgId) return;

    const key = KeyStorePrefixes.OrgRateLimit(rootOrgId);
    let count: number;
    try {
      count = await keyStore.incrementByWithFixedExpiry(key, 1, WINDOW_IN_SECONDS);
    } catch (error) {
      if (Date.now() - lastFailureLogAt > FAILURE_LOG_INTERVAL_MS) {
        lastFailureLogAt = Date.now();
        logger.warn(error, `orgRateLimit: failed to count the request [rootOrgId=${rootOrgId}]`);
      }
      return;
    }
    if (count <= orgLimit) return;

    const ttl = await keyStore.ttl(key).catch(() => 0);
    const retryAfterInSeconds = ttl > 0 ? ttl : 1;
    void reply.header("Retry-After", retryAfterInSeconds);
    throw new RateLimitError({
      message: `Your organization's rate limit was exceeded. Please try again in ${retryAfterInSeconds} seconds`
    });
  });
});
