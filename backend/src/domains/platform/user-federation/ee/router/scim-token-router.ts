import { z } from "zod";

import { ScimEventsSchema, ScimTokensSchema } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TScimTokenRouterDeps } from "./types";

// Mounted at /api/v1/scim beside the SCIM protocol routes, which identity providers call with these tokens.
export const registerScimTokenRouter = async (server: FastifyZodProvider, { scimService }: TScimTokenRouterDeps) => {
  server.route({
    url: "/scim-tokens",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "createScimToken",
      body: z.object({
        organizationId: z.string().trim(),
        description: z.string().trim().max(255).default(""),
        ttlDays: z.number().min(0).max(730).default(0)
      }),
      response: {
        200: z.object({
          scimToken: z.string().trim()
        })
      }
    },
    handler: async (req) => {
      const { scimToken } = await scimService.createToken({
        actor: req.actor,
        orgId: req.body.organizationId,
        description: req.body.description,
        ttlDays: req.body.ttlDays
      });

      return { scimToken };
    }
  });

  server.route({
    url: "/scim-tokens",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "listScimTokens",
      querystring: z.object({
        organizationId: z.string().trim()
      }),
      response: {
        200: z.object({
          scimTokens: z.array(ScimTokensSchema)
        })
      }
    },
    handler: async (req) => {
      const scimTokens = await scimService.listTokens({
        actor: req.actor,
        orgId: req.query.organizationId
      });

      return { scimTokens };
    }
  });

  server.route({
    url: "/scim-tokens/:scimTokenId",
    method: "DELETE",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "deleteScimToken",
      params: z.object({
        scimTokenId: z.string().trim()
      }),
      response: {
        200: z.object({
          scimToken: ScimTokensSchema
        })
      }
    },
    handler: async (req) => {
      const scimToken = await scimService.deleteToken({
        scimTokenId: req.params.scimTokenId,
        actor: req.actor
      });

      return { scimToken };
    }
  });

  server.route({
    url: "/scim-events",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "listScimEvents",
      querystring: z.object({
        since: z.string().trim().optional(),
        limit: z.coerce.number().min(1).max(100).default(30).optional(),
        offset: z.coerce.number().min(0).default(0).optional()
      }),
      response: {
        200: z.object({
          scimEvents: z.array(ScimEventsSchema)
        })
      }
    },
    handler: async (req) => {
      const scimEvents = await scimService.listEvents({
        actor: req.actor,
        since: req.query.since,
        limit: req.query.limit,
        offset: req.query.offset
      });

      return { scimEvents };
    }
  });
};
