import { monitorEventLoopDelay } from "perf_hooks";
import { z } from "zod";

import {
  registerBillingRouter,
  registerIacExecutorRouter,
  registerIacRouter,
  registerIacWebhookRouter,
  registerOrgPlanRouter,
  TDomains
} from "@app/domains/domains";
import { registerAlertingRouter, registerAlertSlackIntegrationRouter } from "@app/domains/platform/alerting/ce/module";
import { registerInAppNotificationsRouter } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { registerOauthServerMetadataRouter } from "@app/domains/platform/oauth-server/ce/module";
import { registerWorkflowIntegrationsRouter } from "@app/domains/platform/workflow-integrations/ce/module";
import { registerCertificateEstRouter } from "@app/ee/routes/est/certificate-est-router";
import { registerMicrosoftAutoenrollmentRouter } from "@app/ee/routes/microsoft-autoenrollment/microsoft-autoenrollment-router";
import { registerPkiScepRouter } from "@app/ee/routes/scep/pki-scep-router";
import { registerV1EERoutes } from "@app/ee/routes/v1";
import { registerAgentVaultMcpOauthServerMetadataRouter } from "@app/ee/routes/v1/agent-vault-routers/agent-vault-mcp-oauth-router";
import { registerV2EERoutes } from "@app/ee/routes/v2";
import { registerAgentVaultManagedMcpMetadataRouter } from "@app/ee/services/agent-vault-managed-mcp-gateway/agent-vault-managed-mcp-metadata-router";
import { registerAgentVaultManagedMcpRouter } from "@app/ee/services/agent-vault-managed-mcp-gateway/agent-vault-managed-mcp-router";
import { ApiDocsTags } from "@app/lib/api-docs";
import { MCP_ENDPOINT_PATH, MCP_RESOURCE_METADATA_PATH } from "@app/lib/auth/oauth";
import { getConfig } from "@app/lib/config/env";
import { logger } from "@app/lib/logger";
import { readLimit } from "@app/server/config/rateLimiter";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";
import { registerMcpResourceMetadataRouter, registerMcpRouter } from "@app/server/routes/mcp/mcp-router";

import { registerV1Routes } from "./v1";
import { registerV2Routes } from "./v2";
import { registerV3Routes } from "./v3";
import { registerV4Routes } from "./v4";

const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();

type TApiRoutesDeps = {
  instanceConfigService: Pick<TInstanceConfigService, "getSettings" | "getOverridableEnv">;
  domains: TDomains;
  isApiRunModeEnabled: boolean;
};

// Kept apart from registerRoutes so scripts/generate-openapi-spec.ts can register the same routes without
// building the services behind them: route definitions alone decide the OpenAPI spec.
export const registerApiRoutes = async (
  server: FastifyZodProvider,
  { instanceConfigService, domains, isApiRunModeEnabled }: TApiRoutesDeps
) => {
  const { billing, inAppNotifications } = domains;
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
    await server.register(registerOauthServerMetadataRouter, {
      prefix: "/.well-known/oauth-authorization-server",
      oauthAuthorizationService: domains.oauthServer.oauthAuthorizationService
    });
    await server.register(registerAgentVaultMcpOauthServerMetadataRouter, {
      prefix: "/.well-known/oauth-authorization-server",
      oauthAuthorizationService: domains.oauthServer.oauthAuthorizationService
    });
    await server.register(registerMcpResourceMetadataRouter, {
      prefix: MCP_RESOURCE_METADATA_PATH,
      oauthAuthorizationService: domains.oauthServer.oauthAuthorizationService
    });
    await server.register(registerAgentVaultManagedMcpMetadataRouter, { prefix: MCP_RESOURCE_METADATA_PATH });
    await server.register(registerMcpRouter, {
      prefix: MCP_ENDPOINT_PATH,
      oauthAuthorizationService: domains.oauthServer.oauthAuthorizationService,
      mcpAccessService: domains.oauthServer.mcpAccessService,
      sessionService: domains.userAccounts.sessionService
    });
    await server.register(registerAgentVaultManagedMcpRouter);
    await server.register(registerPkiScepRouter, { prefix: "/scep" });
    await server.register(registerMicrosoftAutoenrollmentRouter);

    // register routes for v1
    await server.register(
      async (v1Server) => {
        await v1Server.register(
          async (orgServer: FastifyZodProvider) => {
            await registerOrgPlanRouter(orgServer, billing);
            await registerBillingRouter(orgServer, {
              billingOverviewService: billing.billingOverviewService,
              usageBreakdownService: billing.usageBreakdownService,
              subscriptionService: billing.subscriptionService,
              trialService: billing.trialService,
              telemetry: domainTelemetryRecorder(() => server.services.telemetry)
            });
          },
          { prefix: "/organizations" }
        );
        await v1Server.register(
          async (notificationsServer: FastifyZodProvider) => {
            await registerInAppNotificationsRouter(notificationsServer, {
              inAppNotificationInboxService: inAppNotifications.inAppNotificationInboxService,
              telemetry: domainTelemetryRecorder(() => server.services.telemetry)
            });
          },
          { prefix: "/notifications" }
        );
        await v1Server.register(
          async (workflowIntegrationsServer: FastifyZodProvider) => {
            await registerWorkflowIntegrationsRouter(workflowIntegrationsServer, {
              workflowIntegrationService: domains.workflowIntegrations.workflowIntegrationService,
              slackIntegrationService: domains.workflowIntegrations.slackIntegrationService,
              microsoftTeamsIntegrationService: domains.workflowIntegrations.microsoftTeamsIntegrationService,
              slackInteractionService: domains.workflowIntegrations.slackInteractionService,
              auditLogRecorderService: domains.auditLogCore.auditLogRecorderService
            });
          },
          { prefix: "/workflow-integrations" }
        );
        await v1Server.register(
          async (alertsServer: FastifyZodProvider) => {
            await registerAlertingRouter(alertsServer, {
              alertService: domains.alerting.alertService,
              alertChannelTestService: domains.alerting.alertChannelTestService,
              auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
              telemetry: domainTelemetryRecorder(() => server.services.telemetry)
            });
          },
          { prefix: "/alerts" }
        );
        await v1Server.register(
          async (slackServer: FastifyZodProvider) => {
            await registerAlertSlackIntegrationRouter(slackServer, { alertService: domains.alerting.alertService });
          },
          { prefix: "/workflow-integrations/slack" }
        );
        await v1Server.register(
          async (iacServer: FastifyZodProvider) => {
            const iacServices = {
              ...domains.iacManagement,
              auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
              // Legacy services exist only on a running server, so this resolves per request, not at registration.
              get iacIntegrations() {
                return server.services.iacIntegrations;
              }
            };
            await iacServer.register(async (scope: FastifyZodProvider) => registerIacRouter(scope, iacServices), {
              prefix: "/projects"
            });
            await iacServer.register(
              async (scope: FastifyZodProvider) => registerIacExecutorRouter(scope, iacServices),
              { prefix: "/executor" }
            );
            await iacServer.register(
              async (scope: FastifyZodProvider) => registerIacWebhookRouter(scope, iacServices),
              { prefix: "/webhooks" }
            );
          },
          { prefix: "/iac" }
        );
        await v1Server.register(registerV1EERoutes, { domains });
        await v1Server.register(registerV1Routes, { domains });
      },
      { prefix: "/api/v1" }
    );
    await server.register(
      async (v2Server) => {
        await v2Server.register(registerV2EERoutes, { domains });
        await v2Server.register(registerV2Routes, { domains });
      },
      { prefix: "/api/v2" }
    );
    await server.register(
      async (v3Server) => {
        await v3Server.register(registerV3Routes, { domains });
      },
      { prefix: "/api/v3" }
    );
    await server.register(registerV4Routes, { prefix: "/api/v4" });
  }
};
