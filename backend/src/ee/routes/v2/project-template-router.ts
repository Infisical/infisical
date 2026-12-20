import { z } from "zod";

import { ProjectTemplatesV2Schema } from "@app/db/schemas";
import { InfisicalProjectTemplate } from "@app/domains/domains";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ProjectTemplateV2ApplyAction } from "@app/ee/services/project-template-v2/project-template-v2-apply-fns";
import {
  DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS,
  EMPTY_PROJECT_TEMPLATE_V2
} from "@app/ee/services/project-template-v2/project-template-v2-fns";
import {
  ProjectTemplateV2LinkStatus,
  TProjectTemplateV2View
} from "@app/ee/services/project-template-v2/project-template-v2-types";
import { ApiDocsTags, ProjectTemplatesV2 } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText, slugSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

const MAX_SECTION_ITEMS = 500;
const { TEMPLATE, RESPONSE, APPLY, LINK, LINKED_PROJECTS } = ProjectTemplatesV2;

const sectionSchema = <T extends z.ZodTypeAny>(item: T, description: string) =>
  z
    .object({
      strict: z.boolean().default(false).describe(TEMPLATE.strict),
      items: item.array().max(MAX_SECTION_ITEMS)
    })
    .describe(description);

const itemIdSchema = z.string().uuid().describe(TEMPLATE.itemId);
const memberRolesSchema = z.string().trim().min(1).max(64).array().min(1).max(20).describe(TEMPLATE.memberRoles);

const environmentFields = {
  name: auditSafeText(z.string().trim().min(1).max(64)).describe(TEMPLATE.environmentName),
  slug: slugSchema({ field: "Environment slug" }).describe(TEMPLATE.environmentSlug),
  position: z.number().int().min(1).describe(TEMPLATE.environmentPosition)
};

const roleFields = {
  name: auditSafeText(z.string().trim().min(1).max(64)).describe(TEMPLATE.roleName),
  slug: slugSchema({ field: "Role slug" }).describe(TEMPLATE.roleSlug),
  permissions: ProjectPermissionV2Schema.array().max(200).describe(TEMPLATE.rolePermissions)
};

// Users and groups are named by username and slug, not id, so a Terraform config or a template copied to another
// instance stays valid. The stored definition keeps their ids.
const userFields = {
  username: auditSafeText(z.string().trim().min(1).max(255)).nullable().describe(TEMPLATE.username),
  roles: memberRolesSchema
};

const groupFields = {
  slug: auditSafeText(z.string().trim().min(1).max(255)).nullable().describe(TEMPLATE.groupSlug),
  roles: memberRolesSchema
};

const identityFields = {
  identityId: z.string().uuid().nullish().describe(TEMPLATE.identityId),
  identityName: auditSafeText(z.string().trim().min(1).max(255)).nullish().describe(TEMPLATE.identityName),
  roles: memberRolesSchema
};

// Items sent on create can't carry an id yet, so the create schema leaves it out and zod strips any that is sent.
const templateSchema = ({ withItemIds }: { withItemIds: boolean }) => {
  const withId = <T extends z.ZodRawShape>(fields: T) =>
    withItemIds ? z.object({ ...fields, id: itemIdSchema.optional() }) : z.object(fields);

  return {
    environments: sectionSchema(withId(environmentFields), TEMPLATE.environments),
    accessControl: z
      .object({
        roles: sectionSchema(withId(roleFields), TEMPLATE.roles),
        users: sectionSchema(withId(userFields), TEMPLATE.users),
        groups: sectionSchema(withId(groupFields), TEMPLATE.groups),
        identities: sectionSchema(withId(identityFields), TEMPLATE.identities)
      })
      .describe(TEMPLATE.accessControl)
  };
};

const CreateTemplateSchema = templateSchema({ withItemIds: false });
const UpdateTemplateSchema = templateSchema({ withItemIds: true });

const nameSchema = slugSchema({ field: "Name" })
  .refine((name) => name !== InfisicalProjectTemplate.Default, {
    message: `"${InfisicalProjectTemplate.Default}" is reserved for Infisical's built-in project template.`
  })
  .describe(TEMPLATE.name);
const descriptionSchema = auditSafeText(z.string().trim().max(255), { allowMultiline: true })
  .nullish()
  .describe(TEMPLATE.description);

// Responses aren't held to the input rules, so a value stored before a rule tightened still reads back. The sections
// live in the definition jsonb, which the generated schema leaves untyped.
const responseSection = <T extends z.ZodRawShape>(fields: T, description: string) =>
  z
    .object({
      strict: z.boolean().describe(RESPONSE.strict),
      items: z.object({ id: z.string().uuid().describe(RESPONSE.itemId), ...fields }).array()
    })
    .describe(description);

const memberRolesResponseSchema = z.string().array().describe(TEMPLATE.memberRoles);

const { shape: columns } = ProjectTemplatesV2Schema;

const ProjectTemplateV2Schema = z.object({
  id: columns.id.describe(RESPONSE.id),
  orgId: columns.orgId.describe(RESPONSE.orgId),
  name: columns.name.describe(RESPONSE.name),
  revision: columns.revision.describe(RESPONSE.revision),
  createdAt: columns.createdAt.describe(RESPONSE.createdAt),
  updatedAt: columns.updatedAt.describe(RESPONSE.updatedAt),
  description: z.string().nullable().describe(RESPONSE.description),
  isDefault: z.boolean().describe(ProjectTemplatesV2.LIST.isDefault),
  lastAppliedRevision: z.number().nullable().describe(RESPONSE.lastAppliedRevision),
  lastAppliedAt: z.date().nullable().describe(RESPONSE.lastAppliedAt),
  environments: responseSection(
    {
      name: z.string().describe(TEMPLATE.environmentName),
      slug: z.string().describe(TEMPLATE.environmentSlug),
      position: z.number().describe(TEMPLATE.environmentPosition)
    },
    TEMPLATE.environments
  ),
  accessControl: z
    .object({
      roles: responseSection(
        {
          name: z.string().describe(TEMPLATE.roleName),
          slug: z.string().describe(TEMPLATE.roleSlug),
          permissions: ProjectPermissionV2Schema.array().describe(TEMPLATE.rolePermissions)
        },
        TEMPLATE.roles
      ),
      users: responseSection(
        {
          userId: z.string().uuid().describe(RESPONSE.userId),
          username: z.string().nullable().describe(RESPONSE.username),
          roles: memberRolesResponseSchema
        },
        TEMPLATE.users
      ),
      groups: responseSection(
        {
          groupId: z.string().uuid().describe(RESPONSE.groupId),
          slug: z.string().nullable().describe(RESPONSE.groupSlug),
          name: z.string().nullable().describe(RESPONSE.groupName),
          roles: memberRolesResponseSchema
        },
        TEMPLATE.groups
      ),
      identities: responseSection(
        {
          identityId: z.string().uuid().nullable().describe(RESPONSE.identityId),
          identityName: z.string().nullable().describe(RESPONSE.identityName),
          roles: memberRolesResponseSchema
        },
        TEMPLATE.identities
      )
    })
    .describe(TEMPLATE.accessControl)
});

const ProjectTemplateV2SummarySchema = ProjectTemplateV2Schema.pick({
  id: true,
  isDefault: true,
  orgId: true,
  name: true,
  description: true,
  revision: true,
  lastAppliedRevision: true,
  lastAppliedAt: true,
  createdAt: true,
  updatedAt: true
}).extend({
  version: z.number().describe(ProjectTemplatesV2.LIST.version),
  linkedProjectCount: z.number().describe(RESPONSE.linkedProjectCount)
});

// The definition spreads every access control section, so a new section reaches the audit log without another change.
const toAuditTemplate = ({ id, name, description, revision, environments, accessControl }: TProjectTemplateV2View) => ({
  id,
  name,
  description,
  revision,
  definition: { environments, ...accessControl }
});

export const registerProjectTemplateV2Router = async (server: FastifyZodProvider) => {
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
      description:
        "List the organization's project templates (v2), which are for Secrets Management projects, without their environments, roles or members. Infisical's built-in default template is listed first. Legacy templates, created through /api/v1/project-templates, are a separate set: the organization's legacy Secrets Management templates are listed here too, with version 1, so both show in one place, but they're read, updated and deleted only through /api/v1/project-templates. Legacy templates of other project types aren't listed.",
      querystring: z.object({
        offset: z.coerce.number().int().min(0).default(0).describe(ProjectTemplatesV2.LIST.offset),
        limit: z.coerce.number().int().min(1).max(100).default(100).describe(ProjectTemplatesV2.LIST.limit),
        search: z.string().trim().max(64).optional().describe(ProjectTemplatesV2.LIST.search)
      }),
      response: {
        200: z.object({
          projectTemplates: ProjectTemplateV2SummarySchema.array(),
          totalCount: z.number().describe(ProjectTemplatesV2.LIST.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { templates, totalCount } = await server.services.projectTemplateV2.listTemplates({
        actor: req.actor,
        ...req.query
      });
      const auditTemplates = templates.filter((template) => !template.isDefault);

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.GET_PROJECT_TEMPLATES,
          metadata: {
            count: auditTemplates.length,
            templateIds: auditTemplates.map((template) => template.id)
          }
        }
      });

      return { projectTemplates: templates, totalCount };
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
      description:
        "Get a project template (v2) with its environments, roles and members. Legacy templates, created through /api/v1/project-templates, are a separate set and are not returned here; read them with /api/v1/project-templates/{templateId}.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.GET.templateId)
      }),
      response: {
        200: z.object({
          projectTemplate: ProjectTemplateV2Schema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectTemplate = await server.services.projectTemplateV2.getTemplateById({
        actor: req.actor,
        templateId: req.params.templateId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.GET_PROJECT_TEMPLATE,
          metadata: { templateId: projectTemplate.id, templateName: projectTemplate.name }
        }
      });

      return { projectTemplate };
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
      description:
        "Create a project template (v2) for Secrets Management projects. A section left out has strict set to false and no items, except environments, which default to Development, Staging and Production. Projects created from the template stay linked to it.",
      body: z.object({
        name: nameSchema,
        description: descriptionSchema,
        environments: CreateTemplateSchema.environments.optional(),
        accessControl: CreateTemplateSchema.accessControl.partial().optional().describe(TEMPLATE.accessControl)
      }),
      response: {
        201: z.object({
          projectTemplate: ProjectTemplateV2Schema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req, res) => {
      const { name, description, environments, accessControl } = req.body;
      const empty = EMPTY_PROJECT_TEMPLATE_V2;

      const projectTemplate = await server.services.projectTemplateV2.createTemplate({
        actor: req.actor,
        name,
        description,
        template: {
          environments: environments ?? DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS,
          accessControl: {
            roles: accessControl?.roles ?? empty.accessControl.roles,
            users: accessControl?.users ?? empty.accessControl.users,
            groups: accessControl?.groups ?? empty.accessControl.groups,
            identities: accessControl?.identities ?? empty.accessControl.identities
          }
        }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.CREATE_PROJECT_TEMPLATE,
          metadata: toAuditTemplate(projectTemplate)
        }
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.ProjectTemplateCreated,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: { templateId: projectTemplate.id, name: projectTemplate.name, version: 2 }
        })
        .catch(() => {});

      return res.status(201).send({ projectTemplate });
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
        "Replace a project template (v2) with the template sent. Every section is required. Changes reach linked projects only when the template is applied. Legacy templates, created through /api/v1/project-templates, are a separate set and are not updated here.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.UPDATE.templateId)
      }),
      body: z.object({
        revision: z.number().int().min(1).describe(TEMPLATE.revision),
        name: nameSchema,
        description: descriptionSchema,
        ...UpdateTemplateSchema
      }),
      response: {
        200: z.object({
          projectTemplate: ProjectTemplateV2Schema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { revision, name, description, environments, accessControl } = req.body;

      const projectTemplate = await server.services.projectTemplateV2.updateTemplate({
        actor: req.actor,
        templateId: req.params.templateId,
        revision,
        name,
        description,
        template: { environments, accessControl }
      });

      // A save that changed nothing keeps the revision it was sent with and isn't an update.
      if (projectTemplate.revision !== req.body.revision) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          event: {
            type: EventType.UPDATE_PROJECT_TEMPLATE,
            metadata: toAuditTemplate(projectTemplate)
          }
        });
        void server.services.telemetry
          .sendPostHogEvents({
            event: PostHogEventTypes.ProjectTemplateUpdated,
            distinctId: getTelemetryDistinctId(req),
            organizationId: req.actor.orgId,
            properties: { templateId: projectTemplate.id, name: projectTemplate.name, version: 2 }
          })
          .catch(() => {});
      }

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
        "Delete a project template (v2). Linked projects are unlinked and keep everything the template created in them. Legacy templates, created through /api/v1/project-templates, are a separate set and are not deleted here.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.DELETE.templateId)
      }),
      response: {
        200: z.object({
          projectTemplate: ProjectTemplateV2Schema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectTemplate = await server.services.projectTemplateV2.deleteTemplate({
        actor: req.actor,
        templateId: req.params.templateId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.DELETE_PROJECT_TEMPLATE,
          metadata: { templateId: projectTemplate.id, templateName: projectTemplate.name }
        }
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.ProjectTemplateDeleted,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: { templateId: projectTemplate.id, name: projectTemplate.name, version: 2 }
        })
        .catch(() => {});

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
      operationId: "listProjectTemplateV2Projects",
      tags: [ApiDocsTags.ProjectTemplates],
      description: "List the projects linked to a project template, with the outcome of the latest apply to each.",
      params: z.object({
        templateId: z.string().uuid().describe(LINKED_PROJECTS.templateId)
      }),
      querystring: z.object({
        offset: z.coerce.number().int().min(0).default(0).describe(LINKED_PROJECTS.offset),
        limit: z.coerce.number().int().min(1).max(100).default(100).describe(LINKED_PROJECTS.limit)
      }),
      response: {
        200: z.object({
          projects: z
            .object({
              projectId: z.string().describe(LINKED_PROJECTS.projectId),
              projectName: z.string().describe(LINKED_PROJECTS.projectName),
              status: z.nativeEnum(ProjectTemplateV2LinkStatus).describe(LINK.status),
              appliedRevision: z.number().nullable().describe(LINK.appliedRevision),
              appliedAt: z.date().describe(LINK.appliedAt),
              lastError: z.string().nullable().describe(LINK.lastError)
            })
            .array()
            .describe(LINKED_PROJECTS.projects),
          totalCount: z.number().describe(LINKED_PROJECTS.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) =>
      server.services.projectTemplateV2Apply.listLinkedProjects({
        actor: req.actor,
        templateId: req.params.templateId,
        ...req.query
      })
  });

  const applyParams = z.object({
    templateId: z.string().uuid().describe(APPLY.templateId),
    revision: z.coerce.number().int().min(1).describe(APPLY.revision)
  });

  server.route({
    method: "POST",
    url: "/:templateId/apply/:revision/preview",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "previewProjectTemplateV2Apply",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Show what applying a revision of a project template would change in each linked project. Nothing is changed.",
      params: applyParams,
      response: {
        200: z.object({
          applyPreview: z.object({
            templateId: z.string().uuid().describe(APPLY.templateId),
            revision: z.number().describe(APPLY.revision),
            projects: z
              .object({
                projectId: z.string().describe(APPLY.projectId),
                projectName: z.string().describe(APPLY.projectName),
                error: z.string().nullable().describe(APPLY.error),
                operations: z
                  .object({
                    action: z.nativeEnum(ProjectTemplateV2ApplyAction).describe(APPLY.action),
                    section: z.enum(["environments", "roles", "users", "groups", "identities"]).describe(APPLY.section),
                    name: z.string().describe(APPLY.name)
                  })
                  .array()
                  .describe(APPLY.operations)
              })
              .array()
              .describe(APPLY.projects)
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const applyPreview = await server.services.projectTemplateV2Apply.previewApply({
        actor: req.actor,
        templateId: req.params.templateId,
        revision: req.params.revision
      });
      return { applyPreview };
    }
  });

  server.route({
    method: "POST",
    url: "/:templateId/apply/:revision",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "applyProjectTemplateV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Apply a revision of a project template to every linked project. Projects are updated in the background, each on its own, and one that fails leaves the others unaffected. A project skips the run if the template is saved again before the project is reached.",
      params: applyParams,
      response: {
        202: z.object({
          applyRun: z.object({
            templateId: z.string().uuid().describe(APPLY.templateId),
            revision: z.number().describe(APPLY.revision),
            projectCount: z.number().describe(APPLY.projectCount),
            startedAt: z.date().describe(APPLY.startedAt)
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req, res) => {
      const { templateName, ...applyRun } = await server.services.projectTemplateV2Apply.startApply({
        actor: req.actor,
        templateId: req.params.templateId,
        revision: req.params.revision
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.APPLY_PROJECT_TEMPLATE,
          metadata: {
            templateId: applyRun.templateId,
            templateName,
            revision: applyRun.revision,
            projectCount: applyRun.projectCount
          }
        }
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.ProjectTemplateApplied,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: { templateId: applyRun.templateId, projectCount: applyRun.projectCount }
        })
        .catch(() => {});

      return res.status(202).send({ applyRun });
    }
  });
};
