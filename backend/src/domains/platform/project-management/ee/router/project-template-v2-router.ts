import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import { EventType, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";
import { ApiDocsTags, ProjectTemplatesV2 } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { UnpackedPermissionSchema } from "@app/lib/casl/permission-schemas";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { isInfisicalProjectTemplate } from "../models/project-template";
import { ProjectTemplateLinkStatus } from "../models/project-template-link";
import { TProjectTemplateV2Service } from "../services/project-templates-v2/service";

export type TProjectTemplateV2RouterDeps = {
  projectTemplateV2Service: TProjectTemplateV2Service;
  auditLogRecorderService: TAuditLogRecorderService;
};

// Same per-section cap as v1 templates.
const MAX_SECTION_SIZE_IN_BYTES = 32_768;
const MAX_ENVIRONMENTS = 100;
const MAX_ROLES = 100;
const MAX_MEMBERS = 500;
const MAX_PAGE_SIZE = 100;

const withinSizeLimit = (items: unknown[]) => Buffer.byteLength(JSON.stringify(items)) <= MAX_SECTION_SIZE_IN_BYTES;

const itemId = z.string().uuid().optional().describe(ProjectTemplatesV2.CONTENT.itemId);

const section = <T extends z.ZodTypeAny>(item: T, max: number, description: string) =>
  z
    .object({
      strict: z.boolean().describe(ProjectTemplatesV2.CONTENT.strict),
      items: item.array().max(max).refine(withinSizeLimit, { message: "Size limit exceeded" })
    })
    .describe(description);

const memberRoles = z.string().trim().min(1).array().min(1).max(20);

const EnvironmentItemSchema = z.object({
  id: itemId,
  name: z.string().trim().min(1).max(64),
  slug: slugSchema(),
  position: z.number().int().min(1)
});

const RoleItemSchema = z.object({
  id: itemId,
  name: z.string().trim().min(1).max(64),
  slug: slugSchema(),
  permissions: ProjectPermissionV2Schema.array()
});

const UserItemSchema = z.object({
  id: itemId,
  username: z.string().trim().min(1).max(255),
  roles: memberRoles
});

const GroupItemSchema = z.object({
  id: itemId,
  slug: z.string().trim().min(1).max(64),
  roles: memberRoles
});

const IdentityItemSchema = z.object({
  id: itemId,
  identityId: z.string().uuid().optional(),
  identityName: z.string().trim().min(1).max(255).optional(),
  roles: memberRoles
});

const contentSections = {
  environments: section(EnvironmentItemSchema, MAX_ENVIRONMENTS, ProjectTemplatesV2.CONTENT.environments),
  accessControl: z.object({
    roles: section(RoleItemSchema, MAX_ROLES, ProjectTemplatesV2.CONTENT.roles),
    users: section(UserItemSchema, MAX_MEMBERS, ProjectTemplatesV2.CONTENT.users),
    groups: section(GroupItemSchema, MAX_MEMBERS, ProjectTemplatesV2.CONTENT.groups),
    identities: section(IdentityItemSchema, MAX_MEMBERS, ProjectTemplatesV2.CONTENT.identities)
  })
};

const emptySection = { strict: false, items: [] };

const TemplateNameSchema = slugSchema({ field: "name" })
  .refine((val) => !isInfisicalProjectTemplate(val), { message: "The requested project template name is reserved." })
  .describe(ProjectTemplatesV2.CONTENT.name);

const DescriptionSchema = z.string().trim().max(256).nullish().describe(ProjectTemplatesV2.CONTENT.description);

const sectionView = <T extends z.ZodTypeAny>(item: T) => z.object({ strict: z.boolean(), items: item.array() });

const TemplateSummarySchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  type: z.nativeEnum(ProjectType),
  revision: z.number(),
  lastAppliedRevision: z.number().nullable(),
  lastAppliedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date()
});

const TemplateSchema = TemplateSummarySchema.extend({
  environments: sectionView(
    z.object({ id: z.string().uuid(), name: z.string(), slug: z.string(), position: z.number() })
  ),
  accessControl: z.object({
    roles: sectionView(
      z.object({
        id: z.string().uuid(),
        name: z.string(),
        slug: z.string(),
        permissions: UnpackedPermissionSchema.array()
      })
    ),
    users: sectionView(
      z.object({
        id: z.string().uuid(),
        userId: z.string().uuid(),
        username: z.string().nullable(),
        roles: z.string().array()
      })
    ),
    groups: sectionView(
      z.object({
        id: z.string().uuid(),
        groupId: z.string().uuid(),
        slug: z.string().nullable(),
        roles: z.string().array()
      })
    ),
    identities: sectionView(
      z.object({
        id: z.string().uuid(),
        identityId: z.string().uuid().nullable(),
        identityName: z.string().nullable(),
        roles: z.string().array()
      })
    )
  })
});

const pageQuery = (descriptions: { offset: string; limit: string }) => ({
  offset: z.coerce.number().int().min(0).default(0).describe(descriptions.offset),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(MAX_PAGE_SIZE).describe(descriptions.limit)
});

// Mounted at /api/v2/project-templates.
export const registerProjectTemplateV2Router = async (
  server: FastifyZodProvider,
  { projectTemplateV2Service, auditLogRecorderService }: TProjectTemplateV2RouterDeps
) => {
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listProjectTemplatesV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description: "List the organization's project templates, without their environments, roles and members.",
      querystring: z.object({
        type: z.nativeEnum(ProjectType).optional().describe(ProjectTemplatesV2.LIST.type),
        ...pageQuery(ProjectTemplatesV2.LIST)
      }),
      response: {
        200: z.object({
          projectTemplates: TemplateSummarySchema.extend({ linkedProjectCount: z.number() }).array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const result = await projectTemplateV2Service.listTemplates({ actor: req.actor, ...req.query });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_PROJECT_TEMPLATES_V2,
          metadata: {
            count: result.projectTemplates.length,
            templateIds: result.projectTemplates.map((template) => template.id)
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "GET",
    url: "/:templateId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getProjectTemplateV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description: "Get a project template with its environments, roles and members.",
      params: z.object({ templateId: z.string().uuid().describe(ProjectTemplatesV2.GET.templateId) }),
      response: {
        200: z.object({ projectTemplate: TemplateSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectTemplate = await projectTemplateV2Service.getTemplate({
        actor: req.actor,
        templateId: req.params.templateId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_PROJECT_TEMPLATE_V2,
          metadata: { templateId: projectTemplate.id, templateName: projectTemplate.name }
        }
      });

      return { projectTemplate };
    }
  });

  server.route({
    method: "GET",
    url: "/:templateId/projects",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listProjectTemplateV2LinkedProjects",
      tags: [ApiDocsTags.ProjectTemplates],
      description: "List the projects linked to a project template, with the result of each project's latest apply.",
      params: z.object({ templateId: z.string().uuid().describe(ProjectTemplatesV2.LIST_PROJECTS.templateId) }),
      querystring: z.object(pageQuery(ProjectTemplatesV2.LIST_PROJECTS)),
      response: {
        200: z.object({
          projects: z
            .object({
              id: z.string(),
              name: z.string().nullable(),
              slug: z.string().nullable(),
              status: z.nativeEnum(ProjectTemplateLinkStatus),
              appliedRevision: z.number().nullable(),
              lastError: z.string().nullable(),
              updatedAt: z.date()
            })
            .array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { template, projects, totalCount } = await projectTemplateV2Service.listLinkedProjects({
        actor: req.actor,
        templateId: req.params.templateId,
        ...req.query
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_PROJECT_TEMPLATE_V2_LINKED_PROJECTS,
          metadata: { templateId: template.id, templateName: template.name, count: projects.length }
        }
      });

      return { projects, totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "createProjectTemplateV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description: "Create a project template. A section left out has no items and lets projects add their own.",
      body: z.object({
        name: TemplateNameSchema,
        description: DescriptionSchema,
        type: z.nativeEnum(ProjectType).describe(ProjectTemplatesV2.CONTENT.type),
        environments: contentSections.environments.default(emptySection),
        accessControl: z
          .object({
            roles: contentSections.accessControl.shape.roles.default(emptySection),
            users: contentSections.accessControl.shape.users.default(emptySection),
            groups: contentSections.accessControl.shape.groups.default(emptySection),
            identities: contentSections.accessControl.shape.identities.default(emptySection)
          })
          .default({})
      }),
      response: {
        201: z.object({ projectTemplate: TemplateSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      const projectTemplate = await projectTemplateV2Service.createTemplate({ actor: req.actor, template: req.body });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_PROJECT_TEMPLATE_V2,
          metadata: {
            templateId: projectTemplate.id,
            templateName: projectTemplate.name,
            type: projectTemplate.type,
            revision: projectTemplate.revision
          }
        }
      });

      void res.status(201);
      return { projectTemplate };
    }
  });

  server.route({
    method: "PUT",
    url: "/:templateId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateProjectTemplateV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Replace a project template's settings, environments, roles and members. Linked projects change only when the template is applied.",
      params: z.object({ templateId: z.string().uuid().describe(ProjectTemplatesV2.GET.templateId) }),
      body: z.object({
        revision: z.number().int().min(1).describe(ProjectTemplatesV2.CONTENT.revision),
        name: TemplateNameSchema,
        description: DescriptionSchema,
        ...contentSections
      }),
      response: {
        200: z.object({ projectTemplate: TemplateSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { revision, ...template } = req.body;
      const projectTemplate = await projectTemplateV2Service.updateTemplate({
        actor: req.actor,
        templateId: req.params.templateId,
        revision,
        template
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_PROJECT_TEMPLATE_V2,
          metadata: {
            templateId: projectTemplate.id,
            templateName: projectTemplate.name,
            revision: projectTemplate.revision,
            previousRevision: revision
          }
        }
      });

      return { projectTemplate };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:templateId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "deleteProjectTemplateV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Delete a project template. Linked projects are unlinked and keep their environments, roles and members.",
      params: z.object({ templateId: z.string().uuid().describe(ProjectTemplatesV2.DELETE.templateId) }),
      response: {
        200: z.object({ projectTemplate: TemplateSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectTemplate = await projectTemplateV2Service.deleteTemplate({
        actor: req.actor,
        templateId: req.params.templateId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.DELETE_PROJECT_TEMPLATE_V2,
          metadata: { templateId: projectTemplate.id, templateName: projectTemplate.name }
        }
      });

      return { projectTemplate };
    }
  });
};
