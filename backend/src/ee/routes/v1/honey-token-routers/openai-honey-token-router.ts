import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { HONEY_TOKENS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const OpenAIProjectResponseSchema = z.object({ id: z.string(), name: z.string() });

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
          projects: OpenAIProjectResponseSchema.array().describe(HONEY_TOKENS.LIST_OPENAI_PROJECTS.projects)
        })
      }
    },
    handler: async (req) => server.services.honeyToken.listOpenAIProjects(req.query, req.actor)
  });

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
        projectId: z.string().trim().min(1).max(36).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.projectId),
        environment: z.string().trim().min(1).max(64).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.environment),
        secretPath: z.string().trim().min(1).max(1000).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.secretPath),
        connectionId: z.string().uuid().describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.connectionId),
        name: z.string().trim().min(1).max(64).describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.name)
      }),
      response: {
        201: z.object({
          project: OpenAIProjectResponseSchema.describe(HONEY_TOKENS.CREATE_OPENAI_PROJECT.project)
        })
      }
    },
    handler: async (req, res) => {
      const { project, connection } = await server.services.honeyToken.createOpenAIProject(req.body, req.actor);

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.body.projectId,
        event: {
          type: EventType.CREATE_HONEY_TOKEN_OPENAI_PROJECT,
          metadata: {
            connectionId: connection.id,
            connectionName: connection.name,
            openaiProjectId: project.id,
            openaiProjectName: project.name,
            environment: req.body.environment,
            secretPath: req.body.secretPath
          }
        }
      });

      void res.status(201);
      return { project };
    }
  });
};
