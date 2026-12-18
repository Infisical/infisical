import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import {
  DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS,
  EMPTY_PROJECT_TEMPLATE_V2
} from "@app/ee/services/project-template-v2/project-template-v2-fns";
import { TProjectTemplateV2View } from "@app/ee/services/project-template-v2/project-template-v2-types";
import { ApiDocsTags, ProjectTemplatesV2 } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText, slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const MAX_SECTION_ITEMS = 500;
const { TEMPLATE } = ProjectTemplatesV2;

const sectionSchema = <T extends z.ZodTypeAny>(item: T, description: string) =>
  z
    .object({
      strict: z.boolean().describe(TEMPLATE.strict),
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
  username: auditSafeText(z.string().trim().min(1).max(255)).describe(TEMPLATE.username),
  roles: memberRolesSchema
};

const groupFields = {
  slug: auditSafeText(z.string().trim().min(1).max(255)).describe(TEMPLATE.groupSlug),
  roles: memberRolesSchema
};

const identityFields = {
  identityId: z.string().uuid().optional().describe(TEMPLATE.identityId),
  identityName: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(TEMPLATE.identityName),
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

const nameSchema = slugSchema({ field: "Name" }).describe(TEMPLATE.name);
const descriptionSchema = auditSafeText(z.string().trim().max(255), { allowMultiline: true })
  .nullish()
  .describe(TEMPLATE.description);

const ProjectTemplateV2Schema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  type: z.nativeEnum(ProjectType),
  revision: z.number(),
  lastAppliedRevision: z.number().nullable(),
  lastAppliedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  syncSummary: z.object({
    upToDate: z.number(),
    behind: z.number(),
    applying: z.number(),
    failed: z.number()
  }),
  environments: z.object({
    strict: z.boolean(),
    items: z.object({ id: z.string().uuid(), name: z.string(), slug: z.string(), position: z.number() }).array()
  }),
  accessControl: z.object({
    roles: z.object({
      strict: z.boolean(),
      items: z
        .object({
          id: z.string().uuid(),
          name: z.string(),
          slug: z.string(),
          permissions: ProjectPermissionV2Schema.array()
        })
        .array()
    }),
    users: z.object({
      strict: z.boolean(),
      items: z
        .object({
          id: z.string().uuid(),
          userId: z.string().uuid(),
          username: z.string().nullable(),
          roles: z.string().array()
        })
        .array()
    }),
    groups: z.object({
      strict: z.boolean(),
      items: z
        .object({
          id: z.string().uuid(),
          groupId: z.string().uuid(),
          slug: z.string().nullable(),
          name: z.string().nullable(),
          roles: z.string().array()
        })
        .array()
    }),
    identities: z.object({
      strict: z.boolean(),
      items: z
        .object({
          id: z.string().uuid(),
          identityId: z.string().uuid().nullable(),
          identityName: z.string().nullable(),
          roles: z.string().array()
        })
        .array()
    })
  })
});

const ProjectTemplateV2SummarySchema = ProjectTemplateV2Schema.pick({
  id: true,
  orgId: true,
  name: true,
  description: true,
  type: true,
  revision: true,
  lastAppliedRevision: true,
  lastAppliedAt: true,
  createdAt: true,
  updatedAt: true,
  syncSummary: true
}).extend({ linkedProjectCount: z.number() });

// Spreads every access control section, so a new section reaches the audit log without another change here.
const toAuditTemplate = ({
  id,
  name,
  type,
  description,
  revision,
  environments,
  accessControl
}: TProjectTemplateV2View) => ({
  templateId: id,
  templateName: name,
  type,
  description,
  revision,
  environments,
  ...accessControl,
  groups: {
    ...accessControl.groups,
    items: accessControl.groups.items.map(({ id: itemId, groupId, slug, roles }) => ({
      id: itemId,
      groupId,
      slug,
      roles
    }))
  }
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
      description: "List the project templates in the organization, without their environments, roles or members.",
      querystring: z.object({
        offset: z.coerce.number().int().min(0).default(0).describe(ProjectTemplatesV2.LIST.offset),
        limit: z.coerce.number().int().min(1).max(100).default(100).describe(ProjectTemplatesV2.LIST.limit),
        search: z.string().trim().max(64).optional().describe(ProjectTemplatesV2.LIST.search),
        type: z.nativeEnum(ProjectType).optional().describe(ProjectTemplatesV2.LIST.type)
      }),
      response: {
        200: z.object({
          projectTemplates: ProjectTemplateV2SummarySchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { templates, totalCount } = await server.services.projectTemplateV2.listTemplates({
        actor: req.actor,
        ...req.query
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.GET_PROJECT_TEMPLATES_V2,
          metadata: {
            count: templates.length,
            templates: templates.map((template) => ({ templateId: template.id, templateName: template.name }))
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
      description: "Get a project template with its environments, roles and members.",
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
          type: EventType.GET_PROJECT_TEMPLATE_V2,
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
        "Create a project template. A section left out has strict set to false and no items, except environments on a Secrets Management template, which default to Development, Staging and Production. Projects created from the template stay linked to it.",
      body: z.object({
        name: nameSchema,
        description: descriptionSchema,
        type: z.nativeEnum(ProjectType).describe(TEMPLATE.type),
        environments: CreateTemplateSchema.environments.optional(),
        accessControl: CreateTemplateSchema.accessControl.partial().optional().describe(TEMPLATE.accessControl)
      }),
      response: {
        201: z.object({
          projectTemplate: ProjectTemplateV2Schema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      const { name, description, type, environments, accessControl } = req.body;
      const empty = EMPTY_PROJECT_TEMPLATE_V2;

      const projectTemplate = await server.services.projectTemplateV2.createTemplate({
        actor: req.actor,
        name,
        description,
        type,
        template: {
          environments:
            environments ??
            (type === ProjectType.SecretManager ? DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS : empty.environments),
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
          type: EventType.CREATE_PROJECT_TEMPLATE_V2,
          metadata: toAuditTemplate(projectTemplate)
        }
      });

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
        "Replace a project template with the template sent. Every section is required. Changes reach linked projects only when the template is applied.",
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
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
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

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.UPDATE_PROJECT_TEMPLATE_V2,
          metadata: toAuditTemplate(projectTemplate)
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
        "Delete a project template. Linked projects are unlinked and keep everything the template created in them.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.DELETE.templateId)
      }),
      response: {
        200: z.object({
          projectTemplate: ProjectTemplateV2Schema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectTemplate = await server.services.projectTemplateV2.deleteTemplate({
        actor: req.actor,
        templateId: req.params.templateId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.DELETE_PROJECT_TEMPLATE_V2,
          metadata: { templateId: projectTemplate.id, templateName: projectTemplate.name }
        }
      });

      return { projectTemplate };
    }
  });

  const applyProjectSchema = z.object({
    projectId: z.string(),
    projectName: z.string(),
    projectSlug: z.string(),
    status: z.string(),
    appliedRevision: z.number().nullable()
  });

  server.route({
    method: "GET",
    url: "/projects/:projectId/managed-resources",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listProjectTemplateV2ManagedResources",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "List the environments, roles, memberships and machine identities in a project that its project template manages. They can only be changed from the template.",
      params: z.object({
        projectId: z.string().trim().min(1).max(36).describe(ProjectTemplatesV2.LIST_MANAGED_RESOURCES.projectId)
      }),
      response: {
        200: z.object({
          managedResources: z
            .object({
              resourceType: z.string(),
              resourceId: z.string().uuid(),
              templateId: z.string().uuid(),
              templateName: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const managedResources = await server.services.projectTemplateV2.listProjectManagedResources({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { managedResources };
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
      description: "List the projects linked to a project template, with the result of each one's latest apply.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.LIST_PROJECTS.templateId)
      }),
      querystring: z.object({
        offset: z.coerce.number().int().min(0).default(0).describe(ProjectTemplatesV2.LIST_PROJECTS.offset),
        limit: z.coerce.number().int().min(1).max(100).default(100).describe(ProjectTemplatesV2.LIST_PROJECTS.limit),
        search: z.string().trim().max(64).optional().describe(ProjectTemplatesV2.LIST_PROJECTS.search)
      }),
      response: {
        200: z.object({
          projects: applyProjectSchema
            .extend({
              lastAttemptedRevision: z.number().nullable(),
              lastError: z.string().nullable(),
              updatedAt: z.date()
            })
            .array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projects, totalCount } = await server.services.projectTemplateV2.listLinkedProjects({
        actor: req.actor,
        templateId: req.params.templateId,
        ...req.query
      });
      return { projects, totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/:templateId/apply/preview",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "previewProjectTemplateV2Apply",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Show what applying a project template would change in each linked project, without changing anything.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.APPLY.templateId)
      }),
      body: z.object({
        revision: z.number().int().min(1).describe(ProjectTemplatesV2.APPLY.revision)
      }),
      response: {
        200: z.object({
          applyPreview: z.object({
            revision: z.number(),
            projects: applyProjectSchema
              .extend({
                hasChanges: z.boolean(),
                changes: z.object({
                  environments: z.object({
                    created: z.number(),
                    updated: z.number(),
                    adopted: z.number(),
                    reordered: z.boolean()
                  }),
                  roles: z.object({ created: z.number(), updated: z.number(), adopted: z.number() }),
                  members: z.object({ added: z.number(), updated: z.number(), adopted: z.number() }),
                  unlinked: z.number()
                }),
                problems: z.string().array(),
                warnings: z.string().array()
              })
              .array()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { revision, projects } = await server.services.projectTemplateV2.previewApply({
        actor: req.actor,
        templateId: req.params.templateId,
        revision: req.body.revision
      });
      return { applyPreview: { revision, projects } };
    }
  });

  server.route({
    method: "POST",
    url: "/:templateId/apply",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "applyProjectTemplateV2",
      tags: [ApiDocsTags.ProjectTemplates],
      description:
        "Start applying a project template to its linked projects. Each project applies on its own; follow the results in the template's linked projects.",
      params: z.object({
        templateId: z.string().uuid().describe(ProjectTemplatesV2.APPLY.templateId)
      }),
      body: z.object({
        revision: z.number().int().min(1).describe(ProjectTemplatesV2.APPLY.revision),
        projectId: z.string().trim().min(1).max(36).optional().describe(ProjectTemplatesV2.APPLY.projectId)
      }),
      response: {
        202: z.object({
          applyRun: z.object({ runId: z.string().uuid(), revision: z.number() })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      const { template, runId, revision, retriedProject } = await server.services.projectTemplateV2.applyTemplate({
        actor: req.actor,
        templateId: req.params.templateId,
        revision: req.body.revision,
        projectId: req.body.projectId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.APPLY_PROJECT_TEMPLATE_V2,
          metadata: {
            templateId: template.id,
            templateName: template.name,
            revision,
            ...(retriedProject && { project: retriedProject })
          }
        }
      });

      return res.status(202).send({ applyRun: { runId, revision } });
    }
  });
};
