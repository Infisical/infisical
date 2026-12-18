import fp from "fastify-plugin";

import { RateLimitError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { DEFAULT_RATE_LIMITS, orgRateLimit } from "@app/server/config/rateLimiter";

export const injectRateLimits = fp(async (server) => {
  server.decorateRequest("rateLimits");
  server.decorateRequest("rateLimitPlanSlug", null);
  // A route holds one rate limit (its per-actor one), so the org ceiling is a limiter we call ourselves.
  // createRateLimit only exists where @fastify/rate-limit is registered (isRateLimitEnabled).
  const checkOrgLimit = server.hasDecorator("createRateLimit") ? server.createRateLimit(orgRateLimit) : null;

  server.addHook("onRequest", async (req) => {
    if (!req.auth?.orgId) {
      req.rateLimits = DEFAULT_RATE_LIMITS;
      return;
    }

    const { orgId } = req.auth;
    const { rateLimits, slug } = await requestMemoize(requestMemoKeys.licensePlan(orgId), () =>
      server.services.licenseService.getPlan(orgId)
    );
    req.rateLimitPlanSlug = slug;

    // the null coalescing handles plans cached before a limit was added to them
    req.rateLimits = {
      ...DEFAULT_RATE_LIMITS,
      readLimit: rateLimits?.readLimit ?? DEFAULT_RATE_LIMITS.readLimit,
      writeLimit: rateLimits?.writeLimit ?? DEFAULT_RATE_LIMITS.writeLimit,
      secretsLimit: rateLimits?.secretsLimit ?? DEFAULT_RATE_LIMITS.secretsLimit,
      orgLimit: rateLimits?.orgLimit ?? DEFAULT_RATE_LIMITS.orgLimit
    };
  });

  if (!checkOrgLimit) return;

  // preValidation, after the route's verifyAuth (onRequest), so public routes aren't counted even when a token is sent.
  // Routes that let a member leave or switch orgs (skipOrgBlocklistCheck) stay reachable once an org spends its ceiling.
  server.addHook("preValidation", async (req, reply) => {
    if (!req.isAuthVerified || req.rateLimits?.orgLimit == null || !req.actor?.rootOrgId) return;
    if (req.routeOptions.config?.skipOrgBlocklistCheck) return;
    const result = await checkOrgLimit(req);
    if (!result.isAllowed && result.isExceeded) {
      void reply.header("Retry-After", result.ttlInSeconds);
      throw new RateLimitError({
        message: `Your organization's rate limit was exceeded. Please try again in ${result.ttlInSeconds} seconds`
      });
    }
  });
});
