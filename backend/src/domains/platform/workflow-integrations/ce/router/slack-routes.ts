import { z } from "zod";

import { SlackIntegrationsSchema, WorkflowIntegrationsSchema } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, slackInteractionLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { SlackSlashCommandReadiness } from "../models/enums";
import { toSlackIntegrationResponse } from "./responses";
import { TWorkflowIntegrationsRouterDeps } from "./types";

const sanitizedSlackIntegrationSchema = WorkflowIntegrationsSchema.pick({
  id: true,
  description: true,
  slug: true,
  integration: true
})
  .merge(
    SlackIntegrationsSchema.pick({
      teamName: true
    })
  )
  .extend({
    slashCommandsEnabled: z.boolean().describe("Whether this integration answers the /infisical slash command"),
    slashCommandsReadiness: z
      .nativeEnum(SlackSlashCommandReadiness)
      .describe(
        "Whether this integration can answer /infisical: ready, needs-reconnect (installed before Infisical asked for the commands permission) or instance-not-configured (the instance's Slack app has no /infisical command yet)"
      )
  });

const slackInteractionResponseSchema = z.union([
  z.string(),
  z.object({ response_action: z.literal("errors"), errors: z.record(z.string(), z.string()) }),
  z.object({ response_action: z.literal("update"), view: z.record(z.string(), z.unknown()) }),
  z.object({ response_action: z.literal("clear") }),
  z.object({ options: z.array(z.record(z.string(), z.unknown())) }),
  z.object({ option_groups: z.array(z.record(z.string(), z.unknown())) })
]);

export const registerSlackRoutes = async (
  server: FastifyZodProvider,
  {
    slackIntegrationService,
    slackInteractionService,
    auditLogRecorderService
  }: Pick<
    TWorkflowIntegrationsRouterDeps,
    "slackIntegrationService" | "slackInteractionService" | "auditLogRecorderService"
  >
) => {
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
        description: z.string().max(255).optional()
      }),
      response: {
        200: z.string()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const url = await slackIntegrationService.getInstallUrl({
        actor: req.actor,
        ...req.query
      });

      await auditLogRecorderService.record(req.actor, {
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
        id: z.string().uuid(),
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
      const { url, integration } = await slackIntegrationService.getReinstallUrl({
        actor: req.actor,
        id: req.query.id,
        returnTo: req.query.returnTo
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.ATTEMPT_REINSTALL_SLACK_INTEGRATION,
          metadata: {
            id: integration.id,
            slug: integration.slug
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
      const slackIntegrations = await slackIntegrationService.list({
        actor: req.actor
      });
      const readiness = await slackIntegrationService.slashCommandsReadiness(slackIntegrations);

      return slackIntegrations.map((integration) => toSlackIntegrationResponse(integration, readiness));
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
        id: z.string().uuid()
      }),
      response: {
        200: sanitizedSlackIntegrationSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const deletedSlackIntegration = await slackIntegrationService.delete({
        actor: req.actor,
        id: req.params.id
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.DELETE_SLACK_INTEGRATION,
          metadata: {
            id: deletedSlackIntegration.id,
            slug: deletedSlackIntegration.slug
          }
        }
      });

      return toSlackIntegrationResponse(
        deletedSlackIntegration,
        await slackIntegrationService.slashCommandsReadiness([deletedSlackIntegration])
      );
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
        id: z.string().uuid()
      }),
      response: {
        200: sanitizedSlackIntegrationSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const slackIntegration = await slackIntegrationService.getById({
        actor: req.actor,
        id: req.params.id
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_SLACK_INTEGRATION,
          metadata: {
            id: slackIntegration.id,
            slug: slackIntegration.slug
          }
        }
      });

      return toSlackIntegrationResponse(
        slackIntegration,
        await slackIntegrationService.slashCommandsReadiness([slackIntegration])
      );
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
        id: z.string().uuid()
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
      const slackChannels = await slackIntegrationService.listChannels({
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
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateSlackIntegration",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string().uuid()
      }),
      body: z.object({
        slug: slugSchema({ max: 64 }).optional(),
        description: z.string().max(255).optional(),
        slashCommandsEnabled: z
          .boolean()
          .optional()
          .describe("Answer the /infisical slash command in this Slack workspace.")
      }),
      response: {
        200: sanitizedSlackIntegrationSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const slackIntegration = await slackIntegrationService.update({
        actor: req.actor,
        id: req.params.id,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_SLACK_INTEGRATION,
          metadata: {
            id: slackIntegration.id,
            slug: slackIntegration.slug,
            description: slackIntegration.description as string,
            slashCommandsEnabled: req.body.slashCommandsEnabled
          }
        }
      });

      return toSlackIntegrationResponse(
        slackIntegration,
        await slackIntegrationService.slashCommandsReadiness([slackIntegration])
      );
    }
  });

  server.route({
    method: "GET",
    url: "/oauth_redirect",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "handleSlackOAuthCallback",
      // Slack's redirect after the user approves or cancels the install. Every field is optional so a cancelled
      // install (`error` instead of `code`) still reaches the installer, which redirects either way.
      querystring: z.object({
        code: z.string().max(1024).optional(),
        state: z.string().max(4096).optional(),
        error: z.string().max(256).optional()
      })
    },
    handler: async (req, res) => {
      await slackIntegrationService.handleOAuthCallback({
        request: req.raw,
        response: res.raw,
        redirect: async (url) => {
          await res.redirect(url);
        }
      });
    }
  });

  // Slack signs the form body as sent, so this route reads it unparsed. Operators' Slack apps point their
  // Interactivity Request URL here, so the path must not change.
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
        operationId: "receiveSlackInteraction",
        hide: true,
        body: z.string().max(64 * 1024),
        headers: z.object({
          "x-slack-request-timestamp": z.string().max(32).optional(),
          "x-slack-signature": z.string().max(128).optional()
        }),
        response: {
          200: slackInteractionResponseSchema,
          401: z.string()
        }
      },
      handler: async (req) => {
        const isValid = await slackInteractionService.isSignatureValid({
          rawBody: req.body,
          timestamp: req.headers["x-slack-request-timestamp"],
          signature: req.headers["x-slack-signature"]
        });
        if (!isValid) {
          throw new AuthenticationRefusedError({
            message: "Slack request signature is missing, expired or invalid"
          });
        }
        return slackInteractionService.acknowledge(req.body);
      }
    });

    // Operators' Slack apps point the /infisical command's Request URL here, so the path must not change.
    scope.route({
      method: "POST",
      url: "/commands",
      config: {
        rateLimit: slackInteractionLimit
      },
      schema: {
        operationId: "receiveSlackCommand",
        hide: true,
        body: z.string().max(16 * 1024),
        headers: z.object({
          "x-slack-request-timestamp": z.string().max(32).optional(),
          "x-slack-signature": z.string().max(128).optional()
        }),
        response: {
          200: z.union([z.string(), z.object({ response_type: z.literal("ephemeral"), text: z.string() })]),
          401: z.string()
        }
      },
      handler: async (req, res) => {
        const isValid = await slackInteractionService.isSignatureValid({
          rawBody: req.body,
          timestamp: req.headers["x-slack-request-timestamp"],
          signature: req.headers["x-slack-signature"]
        });
        if (!isValid) {
          return res.status(401).send("");
        }
        return slackInteractionService.acknowledgeCommand(req.body);
      }
    });
  });
};
