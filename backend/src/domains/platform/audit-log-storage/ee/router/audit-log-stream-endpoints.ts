import { z } from "zod";

import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { LogProvider, StreamMode } from "../models/audit-log-stream";
import type { TLogStreamCredentials } from "../services/dependencies";
import { AuditLogStreamFiltersSchema } from "./audit-log-stream-schemas";
import type { TAuditLogStreamRouterServices } from "./types";

// Filters are common to every provider, so they're merged onto each provider's body schema here.
const FiltersBodySchema = z.object({
  filters: AuditLogStreamFiltersSchema.nullish()
});

type TAuditLogStreamProviderSchemas<TCredentials extends TLogStreamCredentials> = {
  create: z.ZodType<{ credentials: TCredentials }>;
  update: z.ZodType<{ credentials: TCredentials; streamMode?: StreamMode }>;
  sanitized: z.ZodTypeAny;
};

export const registerAuditLogStreamEndpoints =
  <TCredentials extends TLogStreamCredentials>(
    provider: LogProvider,
    {
      create: createSchema,
      update: updateSchema,
      sanitized: sanitizedResponseSchema
    }: TAuditLogStreamProviderSchemas<TCredentials>
  ) =>
  async (
    server: FastifyZodProvider,
    { auditLogStreamsService, auditLogRecorderService, telemetry }: TAuditLogStreamRouterServices
  ) => {
    const providerNameForOpId = provider
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join("");

    server.route({
      method: "GET",
      url: "/:logStreamId",
      config: {
        rateLimit: readLimit
      },
      schema: {
        operationId: `get${providerNameForOpId}AuditLogStream`,
        params: z.object({
          logStreamId: z.string().uuid()
        }),
        response: {
          200: z.object({
            auditLogStream: sanitizedResponseSchema
          })
        }
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
      handler: async (req) => {
        const auditLogStream = await auditLogStreamsService.getById({
          actor: req.actor,
          logStreamId: req.params.logStreamId,
          provider
        });

        return { auditLogStream };
      }
    });

    server.route({
      method: "POST",
      url: "/",
      config: {
        rateLimit: writeLimit
      },
      schema: {
        operationId: `create${providerNameForOpId}AuditLogStream`,
        body: createSchema.and(FiltersBodySchema),
        response: {
          200: z.object({
            auditLogStream: sanitizedResponseSchema
          })
        }
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
      handler: async (req) => {
        const { credentials, filters } = req.body;

        const { auditLogStream, destinationHost } = await auditLogStreamsService.create({
          actor: req.actor,
          provider,
          credentials,
          filters
        });

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.CREATE_AUDIT_LOG_STREAM,
            metadata: {
              logStreamId: auditLogStream.id,
              provider,
              destinationHost,
              filters: auditLogStream.filters ?? null
            }
          }
        });

        telemetry.record(req, {
          event: TelemetryEventType.AuditLogStreamCreated,
          organizationId: req.actor.org.id,
          properties: { streamId: auditLogStream.id, destinationType: provider }
        });

        return { auditLogStream };
      }
    });

    server.route({
      method: "PATCH",
      url: "/:logStreamId",
      config: {
        rateLimit: writeLimit
      },
      schema: {
        operationId: `update${providerNameForOpId}AuditLogStream`,
        params: z.object({
          logStreamId: z.string().uuid()
        }),
        body: updateSchema.and(FiltersBodySchema),
        response: {
          200: z.object({
            auditLogStream: sanitizedResponseSchema
          })
        }
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
      handler: async (req) => {
        const { credentials, streamMode, filters } = req.body;

        const { auditLogStream, destinationHost } = await auditLogStreamsService.updateById({
          actor: req.actor,
          logStreamId: req.params.logStreamId,
          provider,
          credentials,
          streamMode,
          filters
        });

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.UPDATE_AUDIT_LOG_STREAM,
            metadata: {
              logStreamId: auditLogStream.id,
              provider,
              destinationHost,
              filters: auditLogStream.filters ?? null
            }
          }
        });

        telemetry.record(req, {
          event: TelemetryEventType.AuditLogStreamUpdated,
          organizationId: req.actor.org.id,
          properties: { streamId: auditLogStream.id, destinationType: provider }
        });

        return { auditLogStream };
      }
    });

    server.route({
      method: "DELETE",
      url: "/:logStreamId",
      config: {
        rateLimit: writeLimit
      },
      schema: {
        operationId: `delete${providerNameForOpId}AuditLogStream`,
        params: z.object({
          logStreamId: z.string().uuid()
        }),
        response: {
          200: z.object({
            auditLogStream: sanitizedResponseSchema
          })
        }
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
      handler: async (req) => {
        const { auditLogStream, destinationHost } = await auditLogStreamsService.deleteById({
          actor: req.actor,
          logStreamId: req.params.logStreamId,
          provider
        });

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.DELETE_AUDIT_LOG_STREAM,
            metadata: { logStreamId: auditLogStream.id, provider, destinationHost }
          }
        });

        telemetry.record(req, {
          event: TelemetryEventType.AuditLogStreamDeleted,
          organizationId: req.actor.org.id,
          properties: { streamId: auditLogStream.id, destinationType: provider }
        });

        return { auditLogStream };
      }
    });
  };
