import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { ProviderOptionsSchema, SanitizedAuditLogStreamSchema } from "./audit-log-stream-schemas";
import type { TAuditLogStreamRouterServices } from "./types";

export const registerAuditLogStreamRouter = async (
  server: FastifyZodProvider,
  { auditLogStreamsService }: TAuditLogStreamRouterServices
) => {
  server.route({
    method: "GET",
    url: "/options",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAuditLogStreamOptions",
      response: {
        200: z.object({
          providerOptions: ProviderOptionsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: () => {
      const providerOptions = auditLogStreamsService.listProviderOptions();

      return { providerOptions: providerOptions as z.input<typeof ProviderOptionsSchema>[] };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAuditLogStreams",
      response: {
        200: z.object({
          auditLogStreams: SanitizedAuditLogStreamSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const auditLogStreams = await auditLogStreamsService.list(req.actor);

      // The response schema matches each stream's provider and credentials against that provider's schema.
      return { auditLogStreams: auditLogStreams as z.input<typeof SanitizedAuditLogStreamSchema>[] };
    }
  });
};
