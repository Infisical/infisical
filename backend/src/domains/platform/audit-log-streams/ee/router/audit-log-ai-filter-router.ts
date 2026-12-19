import { z } from "zod";

import { EventType, UserAgentType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, AUDIT_LOGS } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { aiPromptLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import type { TAuditLogAiFilterService } from "../services/audit-log-ai-filter/service";

// Handed in where the router is mounted. Routes never read from server.services.
export type TAuditLogAiFilterRouterDeps = {
  auditLogAiFilterService: TAuditLogAiFilterService;
};

// Mounted under /organization.
export const registerAuditLogAiFilterRouter = async (
  server: FastifyZodProvider,
  { auditLogAiFilterService }: TAuditLogAiFilterRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/audit-logs/generate-filter",
    config: {
      rateLimit: aiPromptLimit
    },
    schema: {
      operationId: "generateOrganizationAuditLogFilter",
      tags: [ApiDocsTags.AuditLogs],
      description: "Turn a question in plain English into an audit log filter, using the organization's AI model",
      body: z.object({
        prompt: z.string().trim().min(1).max(500).describe(AUDIT_LOGS.GENERATE_FILTER.prompt),
        projectId: z.string().trim().min(1).max(36).optional().describe(AUDIT_LOGS.GENERATE_FILTER.projectId),
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .refine((timeZone) => {
            try {
              return Boolean(new Intl.DateTimeFormat("en-US", { timeZone }));
            } catch {
              return false;
            }
          }, "Unknown time zone")
          .default("UTC")
          .describe(AUDIT_LOGS.GENERATE_FILTER.timezone),
        currentFilters: z
          .object({
            property: z.string().trim().min(1).max(32),
            value: z.string().trim().min(1).max(500)
          })
          .array()
          .max(25)
          .default([])
          .describe(AUDIT_LOGS.GENERATE_FILTER.currentFilters)
      }),
      response: {
        200: z.object({
          filter: z
            .object({
              eventType: z.nativeEnum(EventType).array(),
              actorType: z.nativeEnum(ActorType).nullable(),
              actor: z.string().nullable(),
              userAgentType: z.nativeEnum(UserAgentType).nullable(),
              environment: z.string().nullable(),
              secretPath: z.string().nullable(),
              secretKey: z.string().nullable(),
              certificate: z.string().nullable(),
              startDate: z.string().datetime().nullable(),
              endDate: z.string().datetime().nullable()
            })
            .describe(AUDIT_LOGS.GENERATE_FILTER.filter),
          actorName: z.string().nullable().describe(AUDIT_LOGS.GENERATE_FILTER.actorName),
          relativeTimeRange: z.string().nullable().describe(AUDIT_LOGS.GENERATE_FILTER.relativeTimeRange),
          refinesCurrentSearch: z.boolean().describe(AUDIT_LOGS.GENERATE_FILTER.refinesCurrentSearch)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => auditLogAiFilterService.generateFilter({ ...req.body, actor: req.actor })
  });
};
