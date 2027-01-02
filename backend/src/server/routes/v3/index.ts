import { githubOrgSyncSignInHook, TDomains } from "@app/domains/domains";
import { SignupAttributionType } from "@app/domains/platform/telemetry-core/ce/module";
import {
  registerSignInRouter,
  registerSignupRouter as registerDomainSignupRouter
} from "@app/domains/platform/user-accounts/ce/module";
import { getConfig } from "@app/lib/config/env";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { getUserAgentType } from "@app/server/plugins/audit-log";

import { registerCertificatesRouter } from "./deprecated-certificates-router";
import { registerDeprecatedSecretRouter } from "./deprecated-secret-router";
import { registerExternalMigrationRouter } from "./external-migration-router";
import { registerGatewayV3Routers } from "./gateway-routers";
import { registerSignupRouter } from "./signup-router";

export const registerV3Routes = async (server: FastifyZodProvider, { domains }: { domains: TDomains }) => {
  await registerGatewayV3Routers(server, domains);
  await server.register(registerSignupRouter, { prefix: "/signup" });
  await server.register(registerDomainSignupRouter, {
    prefix: "/signup",
    signupService: domains.userAccounts.signupService,
    signupTelemetry: {
      recordOnboarding: (
        req,
        { selectedProduct, selectedProducts, launchDestination, attributionSource, organizationId }
      ) => {
        const distinctId = getTelemetryDistinctId(req);
        const scope = organizationId ? { organizationId } : {};

        if (selectedProduct) {
          void server.services.telemetry.record({
            event: TelemetryEventType.SignupProductSelected,
            distinctId,
            ...scope,
            properties: {
              product: selectedProduct
            }
          });
        }

        if (selectedProducts) {
          const isExploring = selectedProducts.length === 0;
          void server.services.telemetry.record({
            event: TelemetryEventType.SignupProductsSubmitted,
            distinctId,
            ...scope,
            properties: {
              products: selectedProducts,
              productCount: selectedProducts.length,
              isExploring,
              $set_once: {
                signupProducts: selectedProducts,
                signupProductCount: selectedProducts.length,
                signupIsExploring: isExploring
              }
            }
          });
        }

        if (launchDestination) {
          void server.services.telemetry.record({
            event: TelemetryEventType.SignupLaunchDestinationSelected,
            distinctId,
            ...scope,
            properties: {
              launchDestination
            }
          });
        }

        if (attributionSource) {
          void server.services.telemetry.record({
            event: TelemetryEventType.SignupAttributionProvided,
            distinctId,
            ...scope,
            properties: {
              attributionSource,
              attributionType: SignupAttributionType.UserProvided
            }
          });
        }
      }
    }
  });
  await server.register(registerSignInRouter, {
    prefix: "/auth",
    passwordSignInService: domains.userAccounts.passwordSignInService,
    orgSelectionService: domains.userAccounts.orgSelectionService,
    auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
    // Read per call: routes register before the services exist when the OpenAPI spec is generated.
    actorContextService: {
      forPrincipal: (input) => server.services.actorContextService.forPrincipal(input),
      system: (input) => server.services.actorContextService.system(input)
    },
    signInTelemetry: {
      identifyUser: (user) => {
        const distinctId = user.username ?? user.email ?? "";
        if (!distinctId) return;
        void server.services.telemetry.identifyUser(
          distinctId,
          { email: user.email ?? undefined, username: user.username, userId: user.id },
          { skipDedup: true }
        );
      },
      recordPasswordLogin: (user, { email, userAgent }) => {
        const distinctId = user.username ?? user.email ?? "";
        if (!distinctId) return;
        void server.services.telemetry.record({
          event: TelemetryEventType.UserLoginV2,
          distinctId,
          properties: { email, channel: getUserAgentType(userAgent) }
        });
      }
    },
    githubOrgSync: githubOrgSyncSignInHook({
      githubOrgSyncService: domains.userFederationEe.githubOrgSyncService,
      auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
      actorContextService: {
        forPrincipal: (input) => server.services.actorContextService.forPrincipal(input)
      }
    }),
    secureCookies: getConfig().HTTPS_ENABLED
  });
  await server.register(registerDeprecatedSecretRouter, { prefix: "/secrets" });
  await server.register(registerExternalMigrationRouter, { prefix: "/external-migration" });
  await server.register(registerCertificatesRouter, { prefix: "/pki/certificates" });
};
