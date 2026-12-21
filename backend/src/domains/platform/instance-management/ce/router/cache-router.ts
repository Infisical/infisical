import { z } from "zod";

import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { AuthMode } from "@app/lib/auth/actor-types";
import { invalidateCacheLimit, readLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { CacheType } from "../models/cache-invalidation";
import { TInstanceCacheRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router.
export const registerInstanceCacheRouter = async (
  server: FastifyZodProvider,
  { cacheInvalidationService, telemetry }: TInstanceCacheRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/invalidate-cache",
    config: {
      rateLimit: invalidateCacheLimit
    },
    schema: {
      operationId: "invalidateAdminCache",
      body: z.object({
        type: z.nativeEnum(CacheType)
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      await cacheInvalidationService.startInvalidation(req.body.type);

      telemetry.record(req, {
        event: PostHogEventTypes.InvalidateCache,
        organizationId: req.actor.orgId,
        properties: { ...req.auditLogInfo }
      });

      return {
        message: "Cache invalidation job started"
      };
    }
  });

  server.route({
    method: "GET",
    url: "/invalidating-cache-status",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminCacheInvalidationStatus",
      response: {
        200: z.object({
          invalidating: z.boolean()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const invalidating = await cacheInvalidationService.isRunning();

      return {
        invalidating
      };
    }
  });
};
