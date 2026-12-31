import { z } from "zod";

import { ApiDocsTags, SecretScanningProjects } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

export const registerSecretScanningProjectRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/project",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "getSecretScanningProject",
      tags: [ApiDocsTags.SecretScanning],
      description: "Resolve the organization's active Secret Scanning project, creating it on first access.",
      response: {
        200: z.object({ projectId: z.string().describe(SecretScanningProjects.GET_ACTIVE.projectId) })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.secretScanningInstance.resolveActiveProjectId({
        actor: req.actor
      });
      return { projectId };
    }
  });

  server.route({
    method: "GET",
    url: "/instance",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "getSecretScanningInstanceState",
      tags: [ApiDocsTags.SecretScanning],
      description: "Get the active Secret Scanning project and every Secret Scanning project in the organization.",
      response: {
        200: z.object({
          activeProjectId: z.string().nullable().describe(SecretScanningProjects.GET_INSTANCE.activeProjectId),
          projects: z
            .object({
              id: z.string().describe(SecretScanningProjects.GET_INSTANCE.id),
              name: z.string().describe(SecretScanningProjects.GET_INSTANCE.name),
              slug: z.string().describe(SecretScanningProjects.GET_INSTANCE.slug),
              createdAt: z.date().describe(SecretScanningProjects.GET_INSTANCE.createdAt)
            })
            .array()
            .describe(SecretScanningProjects.GET_INSTANCE.projects),
          isMultiInstance: z.boolean().describe(SecretScanningProjects.GET_INSTANCE.isMultiInstance)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) =>
      server.services.secretScanningInstance.getInstanceState({
        actor: req.actor
      })
  });
};
