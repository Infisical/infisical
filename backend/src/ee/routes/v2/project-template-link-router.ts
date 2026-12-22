import { z } from "zod";

import { ProjectTemplateV2LinkStatus } from "@app/ee/services/project-template-v2/project-template-v2-types";
import { ApiDocsTags, ProjectTemplatesV2 } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const { LINK } = ProjectTemplatesV2;

export const registerProjectTemplateLinkRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/:projectId/template-link",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getProjectTemplateLink",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Get the project template a project is linked to and the project's resources it manages, which can't be changed in the project.",
      params: z.object({
        projectId: z.string().trim().min(1).max(36).describe(LINK.projectId)
      }),
      response: {
        200: z.object({
          templateLink: z
            .object({
              templateId: z.string().uuid().describe(LINK.templateId),
              templateName: z.string().describe(LINK.templateName),
              appliedRevision: z.number().nullable().describe(LINK.appliedRevision),
              appliedAt: z.date().describe(LINK.appliedAt),
              status: z.nativeEnum(ProjectTemplateV2LinkStatus).describe(LINK.status),
              lastError: z.string().nullable().describe(LINK.lastError),
              environmentIds: z.string().uuid().array().describe(LINK.environmentIds),
              roleIds: z.string().uuid().array().describe(LINK.roleIds),
              membershipIds: z.string().uuid().array().describe(LINK.membershipIds),
              identityIds: z.string().uuid().array().describe(LINK.identityIds),
              groupIds: z.string().uuid().array().describe(LINK.groupIds)
            })
            .nullable()
            .describe(LINK.templateLink)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const templateLink = await server.services.projectTemplateV2.getProjectTemplateLink({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { templateLink };
    }
  });
};
