import { TDomains } from "@app/domains/domains";
import { registerSignInRouter } from "@app/domains/platform/user-accounts/ce/module";
import { getConfig } from "@app/lib/config/env";
import { getUserAgentType } from "@app/server/plugins/audit-log";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { registerCertificatesRouter } from "./deprecated-certificates-router";
import { registerDeprecatedSecretRouter } from "./deprecated-secret-router";
import { registerExternalMigrationRouter } from "./external-migration-router";
import { registerSignupRouter } from "./signup-router";

export const registerV3Routes = async (server: FastifyZodProvider, { domains }: { domains: TDomains }) => {
  await server.register(registerSignupRouter, { prefix: "/signup" });
  await server.register(registerSignInRouter, {
    prefix: "/auth",
    signInService: domains.userAccounts.signInService,
    auditLogRecorderService: domains.auditLog.auditLogRecorderService,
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
        void server.services.telemetry.sendPostHogEvents({
          event: PostHogEventTypes.UserLoginV2,
          distinctId,
          properties: { email, channel: getUserAgentType(userAgent) }
        });
      }
    },
    githubOrgSync: {
      syncUserGroups: (req, input) =>
        server.services.githubOrgSync.syncUserGroups({ ...input, auditLogInfo: req.auditLogInfo })
    },
    secureCookies: getConfig().HTTPS_ENABLED
  });
  await server.register(registerDeprecatedSecretRouter, { prefix: "/secrets" });
  await server.register(registerExternalMigrationRouter, { prefix: "/external-migration" });
  await server.register(registerCertificatesRouter, { prefix: "/pki/certificates" });
};
