import { z } from "zod";

import { HONEY_TOKENS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

export const registerOpenAIHoneyTokenRouter = async (server: FastifyZodProvider) => {
  server.route({
    url: "/projects",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "listOpenAIHoneyTokenProjects",
      querystring: z.object({
        projectId: z.string().trim().min(1).max(36).describe(HONEY_TOKENS.LIST_OPENAI_PROJECTS.projectId),
        connectionId: z.string().uuid().describe(HONEY_TOKENS.LIST_OPENAI_PROJECTS.connectionId)
      }),
      response: {
        200: z.object({
          projects: z
            .object({ id: z.string(), name: z.string() })
            .array()
            .describe(HONEY_TOKENS.LIST_OPENAI_PROJECTS.projects)
        })
      }
    },
    handler: async (req) => server.services.honeyToken.listOpenAIProjects(req.query, req.actor)
  });
};
