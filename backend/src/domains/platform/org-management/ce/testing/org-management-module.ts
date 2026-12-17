import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeAccessTokenService } from "@app/domains/platform/machine-identities/ce/testing/fake-access-token-service";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { FakeEmailDomainOwnership } from "@app/domains/platform/user-accounts/ce/testing/fake-email-domain-ownership";
import { buildUserAccountsModule } from "@app/domains/platform/user-accounts/ce/testing/user-accounts-module";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";

import { OrgManagementModule, TInvitationConfig } from "../module";

// For integration tests: Postgres, with Access Control, Organizations and User Accounts on the same DB, an in-memory
// key store, and no SSO config nor a mapped role.
export const buildOrgManagementModule = (
  db: TDbClient,
  {
    licenseService = new FakeLicenseService(),
    invitations = {}
  }: { licenseService?: TLicenseService; invitations?: Partial<TInvitationConfig> } = {}
) => {
  const accounts = buildUserAccountsModule(db, undefined, { licenseService });
  const organizations = buildOrganizationsModule(db, { licenseService });
  const { membershipService, roleService } = accessControlServices(db);
  const orgManagement = new OrgManagementModule({
    db,
    keyStore: new InMemoryKeyStore(),
    orgPermissionService: organizations.orgPermissionService,
    orgUserMembershipService: organizations.orgUserMembershipService,
    orgIdentityMembershipService: organizations.orgIdentityMembershipService,
    organizationsService: organizations.organizationsService,
    membershipService,
    licenseService,
    roleService,
    instanceConfigService: new FakeInstanceConfigService(),
    userService: accounts.userService,
    inviteeAccountService: accounts.inviteeAccountService,
    federatedAccountService: accounts.federatedAccountService,
    oneTimeTokenService: accounts.oneTimeTokenService,
    externalGroupRoleMappings: { isRoleMapped: async () => false },
    emailDomainOwnership: new FakeEmailDomainOwnership(),
    oidcEmailPolicy: { findEmailsRefusedByOidc: async () => [] },
    orgSsoMethods: { findOrgAuthMethods: async () => new Map() },
    orgSsoSettings: { findSettings: async () => ({ isSsoEnforced: false, allowsAdminBypass: false }) },
    mailer: new FakeMailer(),
    invitations: {
      siteUrl: "https://app.infisical.test",
      isCloud: false,
      isSmtpConfigured: true,
      authSecret: "org-management-integration-secret",
      signupTokenLifetime: "15m",
      ...invitations
    },
    identityService: new FakeIdentityService(),
    accessTokenService: new FakeAccessTokenService(),
    projectsService: buildProjectsModule(db).projectsService,
    folderGrantPermissions: new FakeSecretsPermissionService()
  });
  return { orgManagement, accounts };
};
