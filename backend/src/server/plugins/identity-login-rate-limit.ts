import { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";

import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { RateLimitError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { isUuidV4 } from "@app/lib/validator";
import { DEFAULT_RATE_LIMITS } from "@app/server/config/rateLimiter";

const WINDOW_IN_SECONDS = 60;
const FAILURE_LOG_INTERVAL_MS = 10_000;
const NO_ORG_SCOPE = "no-org";
const NO_ORG_CACHE_VALUE = "";

export type TIdentityLoginRateLimit = (req: FastifyRequest, reply: FastifyReply, identityId: string) => Promise<void>;

type TIdentityLoginRateLimitOptions = {
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "incrementByWithFixedExpiry" | "ttl">;
  identityService: Pick<TIdentityService, "findById">;
  licenseService: Pick<TLicenseService, "getPlan">;
  organizationsService: Pick<TOrganizationsService, "resolveRootOrgId">;
};

// Login requests carry no token, so the per-plan limits inject-rate-limits.ts applies never reach them. This gives a
// machine identity login its organization's write limit, counted per root organization and IP: sub-organizations run
// on their root's plan, so they share its count, or each one would add another full limit. It runs as a preHandler,
// after the route's identityLoginLimit, so the lookups it makes are capped per IP by that cheaper limit.
export const identityLoginRateLimit = fp<TIdentityLoginRateLimitOptions>(
  async (server, { keyStore, identityService, licenseService, organizationsService }) => {
    if (!server.hasDecorator("createRateLimit")) {
      server.decorate<TIdentityLoginRateLimit>("identityLoginRateLimit", async () => {});
      return;
    }

    let lastFailureLogAt = 0;
    const logFailure = (error: unknown, step: string, identityId: string) => {
      if (Date.now() - lastFailureLogAt <= FAILURE_LOG_INTERVAL_MS) return;
      lastFailureLogAt = Date.now();
      logger.warn(error, `identityLoginRateLimit: failed to ${step} [identityId=${identityId}]`);
    };

    // The id is unauthenticated input, so a miss is cached too: a client retrying a wrong id reaches the database
    // once per TTL rather than once per request.
    const findRootOrgId = async (identityId: string) => {
      if (!isUuidV4(identityId)) return null;

      const cacheKey = KeyStorePrefixes.IdentityLoginRootOrg(identityId);
      const cached = await keyStore.getItem(cacheKey);
      if (cached !== null) return cached || null;

      const identity = await identityService.findById(identityId);
      const rootOrgId = identity?.orgId
        ? await organizationsService.resolveRootOrgId(identity.orgId)
        : NO_ORG_CACHE_VALUE;
      await keyStore.setItemWithExpiry(
        cacheKey,
        rootOrgId ? KeyStoreTtls.IdentityLoginRootOrgInSeconds : KeyStoreTtls.IdentityLoginRootOrgNotFoundInSeconds,
        rootOrgId
      );
      return rootOrgId || null;
    };

    const resolveLimit = async (identityId: string) => {
      try {
        const rootOrgId = await findRootOrgId(identityId);
        if (rootOrgId) {
          const plan = await licenseService.getPlan(rootOrgId);
          return { scope: rootOrgId, max: plan.rateLimits?.writeLimit ?? DEFAULT_RATE_LIMITS.writeLimit };
        }
      } catch (error) {
        logFailure(error, "resolve the organization's limit", identityId);
      }
      return { scope: NO_ORG_SCOPE, max: DEFAULT_RATE_LIMITS.writeLimit };
    };

    server.decorate<TIdentityLoginRateLimit>("identityLoginRateLimit", async (req, reply, identityId) => {
      const { scope, max } = await resolveLimit(identityId);
      const key = KeyStorePrefixes.IdentityLoginRateLimit(scope, req.routeOptions.url ?? req.url, req.realIp);

      let count: number;
      try {
        count = await keyStore.incrementByWithFixedExpiry(key, 1, WINDOW_IN_SECONDS);
      } catch (error) {
        logFailure(error, "count the login", identityId);
        return;
      }
      if (count <= max) return;

      const ttl = await keyStore.ttl(key).catch(() => 0);
      const retryAfterInSeconds = ttl > 0 ? ttl : 1;
      void reply.header("Retry-After", retryAfterInSeconds);
      throw new RateLimitError({
        message: `Rate limit exceeded. Please try again in ${retryAfterInSeconds} seconds`
      });
    });
  }
);
