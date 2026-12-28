import { z } from "zod";

import { IdentityAuthTemplatesSchema } from "@app/db/schemas/identity-auth-templates";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EventType, TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { chunkArray } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AuthTemplateMethod } from "../../ce/services/dependencies";
import { TAuthTemplatePropagation } from "../services/auth-templates/service";
import {
  kubernetesTemplateFieldsCreateSchema,
  kubernetesTemplateFieldsResponseSchema,
  ldapTemplateFieldsResponseSchema,
  ldapTemplateFieldsSchema,
  oidcTemplateFieldsResponseSchema,
  oidcTemplateFieldsSchema,
  TEMPLATE_DELETED_MESSAGE,
  TEMPLATE_VALIDATION_MESSAGES,
  templateFieldsPatchSchema
} from "./auth-template-schemas";
import { TIdentityTemplateRouterDeps } from "./types";

const AUDIT_FANOUT_CHUNK_SIZE = 20;

const templateNameSchema = z
  .string()
  .trim()
  .min(1, TEMPLATE_VALIDATION_MESSAGES.TEMPLATE_NAME_REQUIRED)
  .max(64, TEMPLATE_VALIDATION_MESSAGES.TEMPLATE_NAME_MAX_LENGTH);

// The gateway is stored in columns so it can carry a foreign key, but the API keeps it inside templateFields, so the
// column names stay out of the contract. gatewayId is the retired v1 column.
const templateRowSchema = IdentityAuthTemplatesSchema.omit({
  gatewayId: true,
  gatewayV2Id: true,
  gatewayPoolId: true
});

// The response serializer drops anything a method's shape does not declare, a second barrier behind the redaction.
const sanitizedTemplateSchema = z.discriminatedUnion("authMethod", [
  templateRowSchema.extend({
    authMethod: z.literal(AuthTemplateMethod.Ldap),
    templateFields: ldapTemplateFieldsResponseSchema
  }),
  templateRowSchema.extend({
    authMethod: z.literal(AuthTemplateMethod.Kubernetes),
    templateFields: kubernetesTemplateFieldsResponseSchema
  }),
  templateRowSchema.extend({
    authMethod: z.literal(AuthTemplateMethod.Oidc),
    templateFields: oidcTemplateFieldsResponseSchema
  })
]);

// Each config a template edit, delete or unlink wrote is audited as an update of that identity's auth, in chunks to
// bound the concurrent writes.
const auditPropagation = async (
  auditLogRecorderService: TAuditLogRecorderService,
  actor: TActorContext,
  { authMethod, templateId, templateName, identities }: TAuthTemplatePropagation
) => {
  for (const batch of chunkArray(identities, AUDIT_FANOUT_CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      batch.map(({ identityId, identityName }) => {
        const metadata = { identityId, identityName, templateId, templateName };
        if (authMethod === AuthTemplateMethod.Ldap) {
          return auditLogRecorderService.record(actor, {
            event: { type: EventType.UPDATE_IDENTITY_LDAP_AUTH, metadata }
          });
        }
        if (authMethod === AuthTemplateMethod.Oidc) {
          return auditLogRecorderService.record(actor, {
            event: { type: EventType.UPDATE_IDENTITY_OIDC_AUTH, metadata }
          });
        }
        return auditLogRecorderService.record(actor, {
          event: { type: EventType.UPDATE_IDENTITY_KUBENETES_AUTH, metadata }
        });
      })
    );
  }
};

export const registerIdentityTemplateRouter = async (
  server: FastifyZodProvider,
  { authTemplateService, auditLogRecorderService }: TIdentityTemplateRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      operationId: "createIdentityAuthTemplate",
      hide: false,
      description: "Create identity auth template",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z.discriminatedUnion("authMethod", [
        z.object({
          name: templateNameSchema,
          authMethod: z.literal(AuthTemplateMethod.Ldap),
          templateFields: ldapTemplateFieldsSchema
        }),
        z.object({
          name: templateNameSchema,
          authMethod: z.literal(AuthTemplateMethod.Kubernetes),
          templateFields: kubernetesTemplateFieldsCreateSchema
        }),
        z.object({
          name: templateNameSchema,
          authMethod: z.literal(AuthTemplateMethod.Oidc),
          templateFields: oidcTemplateFieldsSchema
        })
      ]),
      response: {
        200: sanitizedTemplateSchema
      }
    },
    handler: async (req) => {
      const template = await authTemplateService.createTemplate({
        actor: req.actor,
        name: req.body.name,
        authMethod: req.body.authMethod,
        templateFields: req.body.templateFields
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.MACHINE_IDENTITY_AUTH_TEMPLATE_CREATE,
          metadata: {
            templateId: template.id,
            name: template.name
          }
        }
      });

      return template as z.infer<typeof sanitizedTemplateSchema>;
    }
  });

  server.route({
    method: "PATCH",
    url: "/:templateId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      operationId: "updateIdentityAuthTemplate",
      hide: false,
      description: "Update identity auth template",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        templateId: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.TEMPLATE_ID_REQUIRED)
      }),
      body: z.object({
        name: templateNameSchema.optional(),
        templateFields: templateFieldsPatchSchema.optional()
      }),
      response: {
        200: sanitizedTemplateSchema
      }
    },
    handler: async (req) => {
      const { template, propagation } = await authTemplateService.updateTemplate({
        actor: req.actor,
        templateId: req.params.templateId,
        name: req.body.name,
        templateFields: req.body.templateFields
      });

      await auditPropagation(auditLogRecorderService, req.actor, propagation);
      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.MACHINE_IDENTITY_AUTH_TEMPLATE_UPDATE,
          metadata: {
            templateId: template.id,
            name: template.name
          }
        }
      });

      return template as z.infer<typeof sanitizedTemplateSchema>;
    }
  });

  server.route({
    method: "DELETE",
    url: "/:templateId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      operationId: "deleteIdentityAuthTemplate",
      hide: false,
      description: "Delete identity auth template",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        templateId: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.TEMPLATE_ID_REQUIRED)
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    handler: async (req) => {
      const { template, propagation } = await authTemplateService.deleteTemplate({
        actor: req.actor,
        templateId: req.params.templateId
      });

      await auditPropagation(auditLogRecorderService, req.actor, propagation);
      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.MACHINE_IDENTITY_AUTH_TEMPLATE_DELETE,
          metadata: {
            templateId: template.id,
            name: template.name
          }
        }
      });

      return { message: TEMPLATE_DELETED_MESSAGE };
    }
  });

  server.route({
    method: "GET",
    url: "/:templateId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      operationId: "getIdentityAuthTemplate",
      hide: false,
      description: "Get identity auth template by ID",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        templateId: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.TEMPLATE_ID_REQUIRED)
      }),
      response: {
        200: sanitizedTemplateSchema
      }
    },
    handler: async (req) => {
      const template = await authTemplateService.getTemplate({
        actor: req.actor,
        templateId: req.params.templateId
      });

      return template as z.infer<typeof sanitizedTemplateSchema>;
    }
  });

  server.route({
    method: "GET",
    url: "/search",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      operationId: "searchIdentityAuthTemplates",
      hide: false,
      description: "List identity auth templates",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        limit: z.coerce.number().positive().max(100).default(5).optional(),
        offset: z.coerce.number().min(0).default(0).optional(),
        search: z.string().optional()
      }),
      response: {
        200: z.object({
          templates: sanitizedTemplateSchema.array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { templates, totalCount } = await authTemplateService.listTemplates({
        actor: req.actor,
        limit: req.query.limit,
        offset: req.query.offset,
        search: req.query.search
      });

      return { templates: templates as z.infer<typeof sanitizedTemplateSchema>[], totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      operationId: "listIdentityAuthTemplates",
      hide: false,
      description: "Get identity auth templates by authentication method",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        authMethod: z.nativeEnum(AuthTemplateMethod)
      }),
      response: {
        200: sanitizedTemplateSchema.array()
      }
    },
    handler: async (req) => {
      const templates = await authTemplateService.listTemplatesByAuthMethod({
        actor: req.actor,
        authMethod: req.query.authMethod
      });

      return templates as z.infer<typeof sanitizedTemplateSchema>[];
    }
  });

  server.route({
    method: "GET",
    url: "/:templateId/usage",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      operationId: "getIdentityAuthTemplateUsage",
      hide: false,
      description: "Get template usage by template ID",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        templateId: z.string()
      }),
      response: {
        200: z
          .object({
            identityId: z.string(),
            identityName: z.string()
          })
          .array()
      }
    },
    handler: async (req) =>
      authTemplateService.listTemplateUsages({
        actor: req.actor,
        templateId: req.params.templateId
      })
  });

  server.route({
    method: "POST",
    url: "/:templateId/delete-usage",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      operationId: "deleteIdentityAuthTemplateUsage",
      hide: false,
      description: "Unlink identity auth template usage",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        templateId: z.string()
      }),
      body: z.object({
        identityIds: z.string().array()
      }),
      response: {
        200: z
          .object({
            authId: z.string(),
            identityId: z.string(),
            identityName: z.string()
          })
          .array()
      }
    },
    // Answers an empty 200, as it always has: the declared array was never returned.
    handler: async (req) => {
      const propagation = await authTemplateService.unlinkTemplateUsages({
        actor: req.actor,
        templateId: req.params.templateId,
        identityIds: req.body.identityIds
      });

      await auditPropagation(auditLogRecorderService, req.actor, propagation);
      return undefined as unknown as { authId: string; identityId: string; identityName: string }[];
    }
  });
};
