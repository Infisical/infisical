import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { buildUserAccounts, TEST_AUTH_SECRET } from "./build-user-accounts";

// The sign-in services over real Access Control and Organizations, with helpers to add orgs and members. Needs
// crypto initialized.
export const arrangeSignIn = ({ enabledLoginMethods = null }: { enabledLoginMethods?: LoginMethod[] | null } = {}) => {
  const accessControl = buildAccessControl();
  const organizations = buildOrganizations(accessControl);
  const { organizationStore, orgPermissionService, actorContextService, ssoSessionService } = organizations;
  const organizationsService = organizations.organizationsService!;
  const instanceConfigService = new FakeInstanceConfigService({ settings: { enabledLoginMethods } });
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    organizationsService,
    instanceConfigService
  });

  const addOrg = (overrides: Parameters<typeof actorOrg>[0] = {}) => {
    const org = actorOrg(overrides);
    organizationStore.add(org);
    return org;
  };

  const addMember = async (
    orgId: string,
    userId: string,
    {
      role = OrgMembershipRole.Member,
      status = OrgMembershipStatus.Accepted,
      isActive = true
    }: { role?: string; status?: OrgMembershipStatus; isActive?: boolean } = {}
  ) => {
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }],
      status,
      isActive
    });
  };

  const orgMembership = (orgId: string, userId: string) =>
    [...accessControl.grantStore.rows.memberships.values()].find(
      (row) => row.scopeOrgId === orgId && row.actorUserId === userId && row.scope === AccessScope.Organization
    );

  return { ...accounts, accessControl, organizationStore, addOrg, addMember, orgMembership };
};

export type TSignInClaims = Record<string, unknown>;

export const claimsOf = (token: string) => crypto.jwt().verify(token, TEST_AUTH_SECRET) as TSignInClaims;

export const passwordUser = async (accounts: ReturnType<typeof arrangeSignIn>, password = "correct horse") => {
  const user = accounts.userStore.add({ email: "ada@example.com", username: "ada@example.com" });
  accounts.userStore.setPassword(user.id, await crypto.hashing().createHash(password, 4));
  return user;
};

export const orgSelection = (userId: string, organizationId: string, overrides: Record<string, unknown> = {}) => ({
  userAgent: "Mozilla/5.0",
  ipAddress: "10.0.0.1",
  organizationId,
  userId,
  userAuthMethod: AuthMethod.EMAIL,
  ...overrides
});
