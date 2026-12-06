import { registerIdentityProjectPrivilegeV2Router, TDomains } from "@app/domains/domains";
import {
  registerIdentityV2Router,
  registerOrgIdentityMembershipsRouter
} from "@app/domains/platform/machine-identities/ce/module";
import {
  registerOrganizationV2Router,
  registerUserOrganizationsRouter
} from "@app/domains/platform/org-management/ce/module";
import {
  registerMfaSessionRouter,
  registerPasswordV2Router,
  registerSessionV2Router,
  registerSignInMfaRouter,
  registerUserMfaV2Router,
  registerUserV2Router
} from "@app/domains/platform/user-accounts/ce/module";
import { getConfig } from "@app/lib/config/env";
import { injectCertManagerProjectId } from "@app/server/plugins/inject-cert-manager-project-id";
import { buildMachineIdentitiesRouterDeps } from "@app/server/routes/machine-identities-router-deps";

import { registerProjectsEeV2Routers } from "../v1/projects-ee-routers";
import { registerCaRouter } from "./certificate-authority-router";
import { registerDeprecatedGroupProjectRouter } from "./deprecated-group-project-router";
import { registerDeprecatedIdentityProjectRouter } from "./deprecated-identity-project-router";
import { registerDeprecatedProjectMembershipRouter } from "./deprecated-project-membership-router";
import { registerDeprecatedProjectRouter } from "./deprecated-project-router";
import { registerGatewayV2Routers } from "./gateway-routers";
import { registerOrgRouter } from "./organization-router";
import { registerPkiAlertRouter } from "./pki-alert-router";
import { registerPkiTemplatesRouter } from "./pki-templates-router";
import { registerSecretFolderRouter } from "./secret-folder-router";
import { registerSecretImportRouter } from "./secret-import-router";
import { registerServiceTokenRouter } from "./service-token-router";
import { registerUserRouter } from "./user-router";

export const registerV2Routes = async (server: FastifyZodProvider, { domains }: { domains: TDomains }) => {
  const { organizationsService } = domains.organizations;
  const machineIdentitiesRouterDeps = buildMachineIdentitiesRouterDeps(server, domains);
  await server.register(registerIdentityProjectPrivilegeV2Router, {
    prefix: "/identity-project-additional-privilege",
    projectPrivilegeService: domains.projectManagementEe.projectPrivilegeService
  });
  await registerProjectsEeV2Routers(server, domains);
  await registerGatewayV2Routers(server, domains);
  await server.register(registerSignInMfaRouter, {
    prefix: "/auth",
    signInService: domains.userAccounts.signInService,
    mfaFactorService: domains.userAccounts.mfaFactorService,
    passkeyService: domains.userAccounts.passkeyService,
    secureCookies: getConfig().HTTPS_ENABLED
  });
  await server.register(registerMfaSessionRouter, {
    prefix: "/mfa-sessions",
    mfaSessionService: domains.userAccounts.mfaSessionService
  });
  await server.register(
    async (userRouter) => {
      await userRouter.register(registerUserRouter);
      await userRouter.register(registerUserV2Router, {
        userService: domains.userAccounts.userService,
        emailChangeService: domains.userAccounts.emailChangeService,
        signupService: domains.userAccounts.signupService
      });
      await userRouter.register(registerUserMfaV2Router, {
        mfaFactorService: domains.userAccounts.mfaFactorService,
        passkeyService: domains.userAccounts.passkeyService,
        mfaLockoutService: domains.userAccounts.mfaLockoutService,
        mfaSessionService: domains.userAccounts.mfaSessionService,
        userService: domains.userAccounts.userService
      });
      await userRouter.register(registerSessionV2Router, { sessionService: domains.userAccounts.sessionService });
      await userRouter.register(registerUserOrganizationsRouter, { organizationsService });
    },
    { prefix: "/users" }
  );
  await server.register(registerServiceTokenRouter, { prefix: "/service-token" });
  await server.register(registerPasswordV2Router, {
    prefix: "/password",
    credentialService: domains.userAccounts.credentialService,
    secureCookies: getConfig().HTTPS_ENABLED
  });

  await server.register(
    async (pkiRouter) => {
      await pkiRouter.register(injectCertManagerProjectId);
      await pkiRouter.register(registerCaRouter, { prefix: "/ca" });
      await pkiRouter.register(registerPkiTemplatesRouter, { prefix: "/certificate-templates" });
      await pkiRouter.register(registerPkiAlertRouter, { prefix: "/alerts" });
    },
    { prefix: "/pki" }
  );

  await server.register(
    async (orgRouter) => {
      await orgRouter.register(registerOrgRouter);
      await orgRouter.register(registerOrganizationV2Router, {
        organizationsService,
        auditLogSettingsCache: { invalidate: (orgId) => server.services.auditLogSettings.invalidateCache(orgId) }
      });
      await orgRouter.register(registerOrgIdentityMembershipsRouter, machineIdentitiesRouterDeps);
    },
    { prefix: "/organizations" }
  );

  await server.register(registerIdentityV2Router, { prefix: "/identities", ...machineIdentitiesRouterDeps });

  await server.register(registerSecretFolderRouter, { prefix: "/folders" });
  await server.register(registerSecretImportRouter, { prefix: "/secret-imports" });

  // moved to v1/projects
  await server.register(
    async (projectServer) => {
      await projectServer.register(registerDeprecatedProjectRouter);
      await projectServer.register(registerDeprecatedIdentityProjectRouter, {
        identityProjectMembershipService: domains.projectManagement.identityProjectMembershipService
      });
      await projectServer.register(registerDeprecatedGroupProjectRouter);
      await projectServer.register(registerDeprecatedProjectMembershipRouter, {
        invitationService: domains.orgManagement.invitationService
      });
    },
    { prefix: "/workspace" }
  );
};
