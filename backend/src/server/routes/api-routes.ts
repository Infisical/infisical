import { monitorEventLoopDelay } from "perf_hooks";
import { z } from "zod";

import { registerBillingRouter, registerOrgPlanRouter, TDomains } from "@app/domains/domains";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { registerInAppNotificationsRouter } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import {
  registerWorkflowIntegrationsRouter,
  WorkflowIntegrationAuditEvent
} from "@app/domains/platform/workflow-integrations/ce/module";
import { registerCertificateEstRouter } from "@app/ee/routes/est/certificate-est-router";
import { registerMicrosoftAutoenrollmentRouter } from "@app/ee/routes/microsoft-autoenrollment/microsoft-autoenrollment-router";
import { registerPkiScepRouter } from "@app/ee/routes/scep/pki-scep-router";
import { registerV1EERoutes } from "@app/ee/routes/v1";
import { registerV2EERoutes } from "@app/ee/routes/v2";
import { registerV3EERoutes } from "@app/ee/routes/v3";
import { ApiDocsTags } from "@app/lib/api-docs";
import { getConfig } from "@app/lib/config/env";
import { logger } from "@app/lib/logger";
import { readLimit } from "@app/server/config/rateLimiter";
import { registerMcpResourceMetadataRouter, registerMcpRouter } from "@app/server/routes/mcp/mcp-router";
import { registerOauthServerMetadataRouter } from "@app/server/routes/v1/oauth-router";
import { MCP_ENDPOINT_PATH } from "@app/services/oauth-client/oauth-client-fns";

import { registerV1Routes } from "./v1";
import { registerV2Routes } from "./v2";
import { registerV3Routes } from "./v3";
import { registerV4Routes } from "./v4";

// Every Workflow Integrations audit event on the audit catalog's type; a new event fails to compile until it is listed.
const WORKFLOW_INTEGRATION_AUDIT_EVENTS: Record<WorkflowIntegrationAuditEvent, EventType> = {
  [WorkflowIntegrationAuditEvent.AttemptCreateSlackIntegration]: EventType.ATTEMPT_CREATE_SLACK_INTEGRATION,
  [WorkflowIntegrationAuditEvent.AttemptReinstallSlackIntegration]: EventType.ATTEMPT_REINSTALL_SLACK_INTEGRATION,
  [WorkflowIntegrationAuditEvent.DeleteSlackIntegration]: EventType.DELETE_SLACK_INTEGRATION,
  [WorkflowIntegrationAuditEvent.GetSlackIntegration]: EventType.GET_SLACK_INTEGRATION,
  [WorkflowIntegrationAuditEvent.UpdateSlackIntegration]: EventType.UPDATE_SLACK_INTEGRATION,
  [WorkflowIntegrationAuditEvent.CheckMicrosoftTeamsInstallationStatus]:
    EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_CHECK_INSTALLATION_STATUS,
  [WorkflowIntegrationAuditEvent.CreateMicrosoftTeamsIntegration]:
    EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_CREATE,
  [WorkflowIntegrationAuditEvent.DeleteMicrosoftTeamsIntegration]:
    EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_DELETE,
  [WorkflowIntegrationAuditEvent.GetMicrosoftTeamsIntegration]: EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_GET,
  [WorkflowIntegrationAuditEvent.GetMicrosoftTeamsTeams]: EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_GET_TEAMS,
  [WorkflowIntegrationAuditEvent.ListMicrosoftTeamsIntegrations]: EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_LIST,
  [WorkflowIntegrationAuditEvent.UpdateMicrosoftTeamsIntegration]: EventType.MICROSOFT_TEAMS_WORKFLOW_INTEGRATION_UPDATE
};

const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();

type TApiRoutesDeps = {
  instanceConfigService: Pick<TInstanceConfigService, "getSettings" | "getOverridableEnv">;
  billing: TDomains["billing"];
  inAppNotifications: TDomains["inAppNotifications"];
  workflowIntegrations: TDomains["workflowIntegrations"];
  isApiRunModeEnabled: boolean;
};

// Kept apart from registerRoutes so scripts/generate-openapi-spec.ts can register the same routes without
// building the services behind them: route definitions alone decide the OpenAPI spec.
export const registerApiRoutes = async (
  server: FastifyZodProvider,
  { instanceConfigService, billing, inAppNotifications, workflowIntegrations, isApiRunModeEnabled }: TApiRoutesDeps
) => {
  server.route({
    method: "GET",
    url: "/api/status",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getInstanceStatus",
      tags: [ApiDocsTags.Instance],
      description:
        "Get the status of the Infisical instance and the features configured on it. Public and unauthenticated; used by liveness and readiness probes and exempt from the API-wide rate limit.",
      response: {
        200: z.object({
          date: z.date(),
          message: z.string().optional(),
          emailConfigured: z.boolean().optional(),
          inviteOnlySignup: z.boolean().optional(),
          redisConfigured: z.boolean().optional(),
          secretScanningConfigured: z.boolean().optional(),
          samlDefaultOrgSlug: z.string().optional(),
          auditLogStorageDisabled: z.boolean().optional(),
          maxIdentityAccessTokenTTL: z.number().optional()
        })
      }
    },
    handler: async () => {
      const cfg = getConfig();
      const { allowSignUp } = await instanceConfigService.getSettings();
      const { DISABLE_POSTGRES_AUDIT_LOG_STORAGE } = await instanceConfigService.getOverridableEnv();

      const meanLagMs = histogram.mean / 1e6;
      const maxLagMs = histogram.max / 1e6;
      const p99LagMs = histogram.percentile(99) / 1e6;

      logger.info(
        `Event loop stats - Mean: ${meanLagMs.toFixed(2)}ms, Max: ${maxLagMs.toFixed(2)}ms, p99: ${p99LagMs.toFixed(
          2
        )}ms`
      );

      logger.info(`Raw event loop stats: ${JSON.stringify(histogram, null, 2)}`);

      return {
        date: new Date(),
        message: "Ok",
        emailConfigured: cfg.isSmtpConfigured,
        inviteOnlySignup: Boolean(allowSignUp),
        redisConfigured: cfg.isRedisConfigured,
        secretScanningConfigured: cfg.isSecretScanningConfigured,
        samlDefaultOrgSlug: cfg.samlDefaultOrgSlug,
        auditLogStorageDisabled: Boolean(DISABLE_POSTGRES_AUDIT_LOG_STORAGE),
        maxIdentityAccessTokenTTL: cfg.MAX_MACHINE_IDENTITY_TOKEN_AGE
      };
    }
  });

  // A worker-only pod still serves /api/status so liveness and readiness probes keep working, but
  // none of the product API.
  if (isApiRunModeEnabled) {
    // register special routes
    await server.register(registerCertificateEstRouter, { prefix: "/.well-known/est" });
    await server.register(registerOauthServerMetadataRouter, { prefix: "/.well-known/oauth-authorization-server" });
    await server.register(registerMcpResourceMetadataRouter, { prefix: "/.well-known/oauth-protected-resource" });
    await server.register(registerMcpRouter, { prefix: MCP_ENDPOINT_PATH });
    await server.register(registerPkiScepRouter, { prefix: "/scep" });
    await server.register(registerMicrosoftAutoenrollmentRouter);

    // register routes for v1
    await server.register(
      async (v1Server) => {
        await v1Server.register(
          async (orgServer: FastifyZodProvider) => {
            await registerOrgPlanRouter(orgServer, billing);
            await registerBillingRouter(orgServer, billing);
          },
          { prefix: "/organizations" }
        );
        await v1Server.register(
          async (notificationsServer: FastifyZodProvider) => {
            await registerInAppNotificationsRouter(notificationsServer, inAppNotifications);
          },
          { prefix: "/notifications" }
        );
        await v1Server.register(
          async (workflowIntegrationsServer: FastifyZodProvider) => {
            await registerWorkflowIntegrationsRouter(workflowIntegrationsServer, {
              workflowIntegrationService: workflowIntegrations.workflowIntegrationService,
              slackIntegrationService: workflowIntegrations.slackIntegrationService,
              microsoftTeamsIntegrationService: workflowIntegrations.microsoftTeamsIntegrationService,
              siteUrl: getConfig().SITE_URL,
              auditLog: {
                record: (req, { orgId, type, metadata }) =>
                  server.services.auditLog.createAuditLog({
                    ...req.auditLogInfo,
                    orgId: orgId ?? req.actor.orgId,
                    event: { type: WORKFLOW_INTEGRATION_AUDIT_EVENTS[type], metadata }
                  } as Parameters<typeof server.services.auditLog.createAuditLog>[0])
              }
            });
          },
          { prefix: "/workflow-integrations" }
        );
        await v1Server.register(registerV1EERoutes);
        await v1Server.register(registerV1Routes);
      },
      { prefix: "/api/v1" }
    );
    await server.register(
      async (v2Server) => {
        await v2Server.register(registerV2EERoutes);
        await v2Server.register(registerV2Routes);
      },
      { prefix: "/api/v2" }
    );
    await server.register(
      async (v3Server) => {
        await v3Server.register(registerV3EERoutes);
        await v3Server.register(registerV3Routes);
      },
      { prefix: "/api/v3" }
    );
    await server.register(registerV4Routes, { prefix: "/api/v4" });
  }
};
