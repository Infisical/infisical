import { z } from "zod";

import { SlackIntegrationsSchema, WorkflowIntegrationsSchema } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { readLimit, slackInteractionLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { isReturnPathInOrg } from "@app/services/slack/slack-scopes";

const sanitizedSlackIntegrationSchema = WorkflowIntegrationsSchema.pick({
  id: true,
  description: true,
  slug: true,
  integration: true
}).merge(
  SlackIntegrationsSchema.pick({
    teamName: true
  })
);

export const registerSlackRouter = async (server: FastifyZodProvider) => {
  const appCfg = getConfig();

  server.route({
    method: "GET",
    url: "/install",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getSlackInstallUrl",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        slug: slugSchema({ max: 64 }),
        description: z.string().optional()
      }),
      response: {
        200: z.string()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const url = await server.services.slack.getInstallUrl({
        actor: req.actor,
        ...req.query
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.ATTEMPT_CREATE_SLACK_INTEGRATION,
          metadata: {
            slug: req.query.slug,
            description: req.query.description
          }
        }
      });

      return url;
    }
  });

  server.route({
    method: "GET",
    url: "/reinstall",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getSlackReinstallUrl",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        id: z.string(),
        returnTo: z
          .string()
          .max(1024)
          .optional()
          .describe("A path in this organization to open after Slack redirects back. Other values are ignored.")
      }),
      response: {
        200: z.string()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const url = await server.services.slack.getReinstallUrl({
        actor: req.actor,
        id: req.query.id,
        returnTo: req.query.returnTo
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.ATTEMPT_REINSTALL_SLACK_INTEGRATION,
          metadata: {
            id: req.query.id
          }
        }
      });

      return url;
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSlackIntegrations",
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: sanitizedSlackIntegrationSchema.array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const slackIntegrations = await server.services.slack.getSlackIntegrationsByOrg({
        actor: req.actor
      });

      return slackIntegrations;
    }
  });

  server.route({
    method: "GET",
    url: "/:id/alert-count",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getSlackIntegrationAlertCount",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({ alertCount: z.number() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const alertCount = await server.services.slack.getSlackIntegrationAlertCount({
        actor: req.actor,
        id: req.params.id
      });

      return { alertCount };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteSlackIntegration",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string()
      }),
      response: {
        200: sanitizedSlackIntegrationSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const deletedSlackIntegration = await server.services.slack.deleteSlackIntegration({
        actor: req.actor,
        id: req.params.id
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: deletedSlackIntegration.orgId,
        event: {
          type: EventType.DELETE_SLACK_INTEGRATION,
          metadata: {
            id: deletedSlackIntegration.id
          }
        }
      });

      return deletedSlackIntegration;
    }
  });

  server.route({
    method: "GET",
    url: "/:id",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getSlackIntegration",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string()
      }),
      response: {
        200: sanitizedSlackIntegrationSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const slackIntegration = await server.services.slack.getSlackIntegrationById({
        actor: req.actor,
        id: req.params.id
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: slackIntegration.orgId,
        event: {
          type: EventType.GET_SLACK_INTEGRATION,
          metadata: {
            id: slackIntegration.id
          }
        }
      });

      return slackIntegration;
    }
  });

  server.route({
    method: "GET",
    url: "/:id/channels",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSlackIntegrationChannels",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string()
      }),
      response: {
        200: z
          .object({
            name: z.string(),
            id: z.string(),
            isArchived: z.boolean()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const slackChannels = await server.services.slack.getSlackIntegrationChannels({
        actor: req.actor,
        id: req.params.id
      });

      return slackChannels;
    }
  });

  server.route({
    method: "PATCH",
    url: "/:id",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "updateSlackIntegration",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string()
      }),
      body: z.object({
        slug: slugSchema({ max: 64 }).optional(),
        description: z.string().optional()
      }),
      response: {
        200: sanitizedSlackIntegrationSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const slackIntegration = await server.services.slack.updateSlackIntegration({
        actor: req.actor,
        id: req.params.id,
        ...req.body
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: slackIntegration.orgId,
        event: {
          type: EventType.UPDATE_SLACK_INTEGRATION,
          metadata: {
            id: slackIntegration.id,
            slug: slackIntegration.slug,
            description: slackIntegration.description as string
          }
        }
      });

      return slackIntegration;
    }
  });

  server.route({
    method: "GET",
    url: "/oauth_redirect",
    config: {
      rateLimit: readLimit
    },
    handler: async (req, res) => {
      const installer = await server.services.slack.getSlackInstaller();

      return installer.handleCallback(req.raw, res.raw, {
        failureAsync: async () => {
          return res.redirect(appCfg.SITE_URL as string);
        },
        successAsync: async (installation) => {
          const metadata = JSON.parse(installation.metadata || "{}") as { orgId?: string; returnTo?: string };

          // Fall back to the site root (like the failure path) if orgId is missing, rather than
          // redirecting to a broken /organizations/undefined/settings page.
          if (!metadata.orgId) {
            return res.redirect(appCfg.SITE_URL as string);
          }

          if (isReturnPathInOrg(metadata.orgId, metadata.returnTo)) {
            return res.redirect(`${appCfg.SITE_URL}${metadata.returnTo}`);
          }

          return res.redirect(
            `${appCfg.SITE_URL}/organizations/${metadata.orgId}/settings?selectedTab=workflow-integrations`
          );
        }
      });
    }
  });

  // Slack signs the form body as sent, so this route reads it unparsed.
  await server.register(async (scope: FastifyZodProvider) => {
    scope.removeContentTypeParser("application/x-www-form-urlencoded");
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
      done(null, body);
    });

    scope.route({
      method: "POST",
      url: "/interactions",
      config: {
        rateLimit: slackInteractionLimit
      },
      schema: {
        hide: true,
        body: z.string().max(64 * 1024),
        headers: z.object({
          "x-slack-request-timestamp": z.string().max(32).optional(),
          "x-slack-signature": z.string().max(128).optional()
        }),
        response: {
          200: z.union([
            z.string(),
            z.object({ response_action: z.literal("errors"), errors: z.record(z.string(), z.string()) })
          ]),
          401: z.string()
        }
      },
      handler: async (req, res) => {
        const isValid = await server.services.approvalSlackInteraction.isSignatureValid({
          rawBody: req.body,
          timestamp: req.headers["x-slack-request-timestamp"],
          signature: req.headers["x-slack-signature"]
        });
        if (!isValid) {
          return res.status(401).send("");
        }

        const immediateResponse = server.services.approvalSlackInteraction.getImmediateResponse(req.body);
        if (immediateResponse) return immediateResponse;

        void server.services.approvalSlackInteraction.handleInteraction(req.body).catch((err) => {
          req.log.error(err, "Failed to handle a Slack interaction");
        });
        return "";
      }
    });
  });
};
