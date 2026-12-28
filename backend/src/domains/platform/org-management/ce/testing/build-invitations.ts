import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import {
  buildUserAccounts,
  TEST_AUTH_SECRET
} from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { SsoProvider } from "@app/lib/types";

import { InviteQuotaCache } from "../data-access/invite-quota-cache";
import { TInvitationConfig } from "../module";
import { TOidcEmailPolicy, TOrgSsoEnforcement, TOrgSsoMethods, TOrgSsoSettings } from "../services/dependencies";
import { InvitationMailService } from "../services/invitation-mail/service";
import { InvitationReminderService } from "../services/invitation-reminders/service";
import { InvitationResendService } from "../services/invitation-resends/service";
import { InvitationVerificationService } from "../services/invitation-verification/service";
import { InvitationService } from "../services/invitations/service";
import { InviteQuotaService } from "../services/invite-quota/service";

export const TEST_SITE_URL = "https://app.infisical.test";

const TEST_INVITATION_CONFIG: TInvitationConfig = {
  siteUrl: TEST_SITE_URL,
  isCloud: false,
  isSmtpConfigured: true,
  authSecret: TEST_AUTH_SECRET,
  signupTokenLifetime: "15m"
};

// An OIDC config refusing the emails of these "orgId:domain" pairs.
class FakeOidcEmailPolicy implements TOidcEmailPolicy {
  readonly refusedDomains = new Set<string>();

  async findEmailsRefusedByOidc(orgId: string, emails: string[]): Promise<string[]> {
    return emails.filter((email) => this.refusedDomains.has(`${orgId}:${email.split("@")[1]}`));
  }
}

// Every invitation service over in-memory Access Control, Organizations and User Accounts, wired as the module wires
// them. A root org "Corp" (slug corp) with a sub-org "Team", both administered by `inviter`.
export const buildInvitations = async ({
  invitations = {},
  authEnforced = false,
  bypassOrgAuthEnabled = false,
  emailLogin = true,
  newPrivilegeSystem = true
}: {
  invitations?: Partial<TInvitationConfig>;
  authEnforced?: boolean;
  bypassOrgAuthEnabled?: boolean;
  emailLogin?: boolean;
  newPrivilegeSystem?: boolean;
} = {}) => {
  const config = { ...TEST_INVITATION_CONFIG, ...invitations };
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const organizations = buildOrganizations({ ...accessControl, licenseService });
  const { organizationStore, orgPermissionService } = organizations;
  const organizationsService = organizations.organizationsService!;
  const keyStore = new InMemoryKeyStore();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    organizationsService,
    licenseService,
    keyStore,
    instanceConfigService: new FakeInstanceConfigService({
      settings: emailLogin ? {} : { enabledLoginMethods: ["google"] }
    })
  });
  const oidcEmailPolicy = new FakeOidcEmailPolicy();
  const ssoMethods = new Map<string, SsoProvider>();
  const orgSsoMethods: TOrgSsoMethods & { methods: Map<string, SsoProvider> } = {
    methods: ssoMethods,
    findOrgAuthMethods: async (orgIds) =>
      new Map(orgIds.flatMap((orgId) => (ssoMethods.has(orgId) ? [[orgId, ssoMethods.get(orgId)!]] : [])))
  };
  const ssoSettings = new Map<string, TOrgSsoEnforcement>();
  const orgSsoSettings: TOrgSsoSettings = {
    findSettings: async (orgId) =>
      ssoSettings.get(orgId) ??
      ((await organizationStore.find(orgId)) ? { isSsoEnforced: false, allowsAdminBypass: false } : null)
  };
  const { membershipService } = accessControl;
  const { userService, oneTimeTokenService, instanceConfigService } = accounts;
  const invitationMailService = new InvitationMailService(accounts.mailer, orgSsoMethods, {
    siteUrl: config.siteUrl,
    isSmtpConfigured: config.isSmtpConfigured
  });
  const inviteQuotaService = new InviteQuotaService(licenseService, new InviteQuotaCache(keyStore), {
    isCloud: config.isCloud
  });
  const invitationService = new InvitationService(
    userService,
    accounts.inviteeAccountService,
    accounts.federatedAccountService,
    oneTimeTokenService,
    organizations.orgUserMembershipService!,
    membershipService,
    organizationsService,
    orgSsoSettings,
    instanceConfigService,
    accounts.emailDomainOwnership,
    oidcEmailPolicy,
    inviteQuotaService,
    invitationMailService
  );
  const invitationResendService = new InvitationResendService(
    orgPermissionService,
    userService,
    membershipService,
    organizationsService,
    orgSsoSettings,
    instanceConfigService,
    oneTimeTokenService,
    inviteQuotaService,
    invitationMailService
  );
  const invitationVerificationService = new InvitationVerificationService(
    userService,
    membershipService,
    oneTimeTokenService,
    organizationsService,
    orgSsoSettings,
    instanceConfigService,
    { authSecret: config.authSecret, signupTokenLifetime: config.signupTokenLifetime }
  );
  const invitationReminderService = new InvitationReminderService(
    membershipService,
    organizationsService,
    orgSsoSettings,
    oneTimeTokenService,
    invitationMailService
  );

  const root = actorOrg({
    name: "Corp",
    shouldUseNewPrivilegeSystem: newPrivilegeSystem,
    ssoPolicy: { authEnforced, bypassOrgAuthEnabled }
  });
  const subOrg = actorOrg({ name: "Team", rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root, "corp");
  ssoSettings.set(root.id, { isSsoEnforced: Boolean(authEnforced), allowsAdminBypass: Boolean(bypassOrgAuthEnabled) });
  organizationStore.add(subOrg, "team");
  organizationStore.setDefaultMembershipRole(root.id, OrgMembershipRole.Member);
  organizationStore.setDefaultMembershipRole(subOrg.id, OrgMembershipRole.Member);

  const inviter = accounts.userStore.add({ email: "admin@corp.com", username: "admin@corp.com", firstName: "Ada" });
  const addMember = (orgId: string, userId: string, role: string = OrgMembershipRole.Member, extra = {}) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }],
      ...extra
    });
  await addMember(root.id, inviter.id, OrgMembershipRole.Admin, { status: OrgMembershipStatus.Accepted });
  await addMember(subOrg.id, inviter.id, OrgMembershipRole.Admin, { status: OrgMembershipStatus.Accepted });
  const principal = userPrincipal({ id: inviter.id });
  const memberOf = (orgId: string, userId: string) =>
    membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.user(userId));
  const userByEmail = (email: string) => accounts.userStore.findByUsername(email);
  const tokenOf = (link: string) => new URL(link).searchParams.get("token") as string;

  return {
    orgSsoMethods,
    ...accounts,
    ...accessControl,
    invitationService,
    invitationResendService,
    invitationVerificationService,
    invitationReminderService,
    oidcEmailPolicy,
    organizationStore,
    licenseService,
    keyStore,
    root,
    subOrg,
    inviter,
    addMember,
    memberOf,
    userByEmail,
    tokenOf,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg })
  };
};

// Asserts a signup link the invitation services build, whose token is random.
export const expectSignupLink = (link: string | undefined, query: string) => {
  const prefix = `${TEST_SITE_URL}/signupinvite?token=`;
  expect(link?.startsWith(prefix)).toBe(true);
  expect(link?.endsWith(query)).toBe(true);
  expect(link?.length).toBeGreaterThan(prefix.length + query.length);
};
