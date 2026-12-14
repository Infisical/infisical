import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { HONEY_TOKENS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

export const registerOpenAIHoneyTokenRouter = async (server: FastifyZodProvider) => {
  server.route({
    url: "/projects",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "createOpenAIHoneyTokenProject",
      body: z.object({
        projectId: z.string().trim().min(1).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.projectId),
        environment: z.string().trim().min(1).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.environment),
        secretPath: z.string().trim().min(1).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.secretPath),
        connectionId: z.string().uuid().describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.connectionId),
        name: z.string().trim().min(1).max(64).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.name)
      }),
      response: {
        200: z.object({
          project: z.object({ id: z.string(), name: z.string() }).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.project)
        })
      }
    },
    handler: async (req) => {
      const { project } = await server.services.honeyToken.createOpenAIProject(req.body, req.actor);

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.body.projectId,
        event: {
          type: EventType.CREATE_HONEY_TOKEN_OPENAI_PROJECT,
          metadata: {
            connectionId: req.body.connectionId,
            openaiProjectId: project.id,
            openaiProjectName: project.name,
            environment: req.body.environment,
            secretPath: req.body.secretPath
          }
        }
      });

      return { project };
    }
  });
};
