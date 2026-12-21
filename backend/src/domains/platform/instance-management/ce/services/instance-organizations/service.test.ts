import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { Meter, SeatUsage } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { crypto } from "@app/lib/crypto/cryptography";

import { AdminOrganizationInvite } from "../../models/admin-organization-invite";
import { TInstanceManagementStores } from "../dependencies";
import { InstanceOrganizationService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const tx = {} as never;

const arrange = ({ isCloud = false, isDevelopmentMode = false } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const organizations = buildOrganizations({ ...accessControl, licenseService });
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService: organizations.orgPermissionService,
    actorContextService: organizations.actorContextService,
    ssoSessionService: organizations.ssoSessionService,
    organizationsService: organizations.organizationsService!,
    licenseService
  });
  const usageMeteringService = new FakeUsageMeteringService();
  const service = new InstanceOrganizationService(
    new InMemoryTransactionRunner<TInstanceManagementStores>(
      { snapshot: () => null, restore: () => undefined },
      (locks) => ({ locks })
    ),
    organizations.organizationsService!,
    organizations.orgUserMembershipService!,
    accessControl.membershipService,
    accounts.userService,
    accounts.inviteeAccountService,
    accounts.oneTimeTokenService,
    licenseService,
    usageMeteringService,
    accounts.mailer,
    { isCloud, isDevelopmentMode, siteUrl: "https://app.example.com" }
  );
  const org = actorOrg({ name: "Acme" });
  organizations.organizationStore.add(org);
  const memberOf = (orgId: string, userId: string) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.user(userId));
  return { ...accounts, accessControl, licenseService, usageMeteringService, service, org, memberOf };
};

describe("InstanceOrganizationService.authorizeCreate", () => {
  test("should return the admins to invite, each address once", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const invite = await service.authorizeCreate({ inviteAdminEmails: ["Ada@Example.com", "ada@example.com"] });

    // Assert
    expect(invite.emails).toEqual(["ada@example.com"]);
  });

  test("should refuse on Infisical Cloud", async () => {
    // Setup
    const { service } = arrange({ isCloud: true });

    // Action
    const result = service.authorizeCreate({ inviteAdminEmails: ["ada@example.com"] });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "This endpoint is not supported for cloud instances" })
    );
  });

  test("should allow a cloud instance running in development mode", async () => {
    // Setup
    const { service } = arrange({ isCloud: true, isDevelopmentMode: true });

    // Action
    const invite = await service.authorizeCreate({ inviteAdminEmails: ["ada@example.com"] });

    // Assert
    expect(invite.emails).toEqual(["ada@example.com"]);
  });

  test("should refuse when the instance's plan has no seat left", async () => {
    // Setup
    const { service, licenseService } = arrange();
    licenseService.instance.features = { ...testFeatures(), slug: "pro", identityLimit: 1 };
    licenseService.getSeatUsage = async () => SeatUsage.create({ membersUsed: 1, identitiesUsed: 1 });

    // Action
    const result = service.authorizeCreate({ inviteAdminEmails: ["ada@example.com"] });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        name: "InviteUser",
        message: "Failed to invite member due to member limit reached. Upgrade plan to invite more members."
      })
    );
  });
});

describe("InstanceOrganizationService.within.inviteAdmins", () => {
  test("should make an existing account an accepted admin and a new address an invited one", async () => {
    // Setup
    const { service, userStore, org, memberOf } = arrange();
    const existing = userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: true });
    const invite = AdminOrganizationInvite.create(["ada@example.com", "grace@example.com"]);

    // Action
    const admins = await service.within(tx).inviteAdmins({ organizationId: org.id, invite });

    // Assert
    expect(admins.map((admin) => admin.username)).toEqual(["ada@example.com", "grace@example.com"]);
    const [accepted, invited] = await Promise.all(admins.map((admin) => memberOf(org.id, admin.id)));
    expect(admins[0].id).toBe(existing.id);
    expect(accepted).toMatchObject({ status: OrgMembershipStatus.Accepted });
    expect(invited).toMatchObject({ status: OrgMembershipStatus.Invited, inviteEmail: "grace@example.com" });
    expect(accepted?.roles.map(({ role }) => role)).toEqual([OrgMembershipRole.Admin]);
    expect(invited?.roles.map(({ role }) => role)).toEqual([OrgMembershipRole.Admin]);
  });
});

describe("InstanceOrganizationService.finishCreate", () => {
  test("should count the seats and mail an assignment to an account and an invitation to a new address", async () => {
    // Setup
    const { service, userStore, usageMeteringService, mailer, org } = arrange();
    const inviter = userStore.add({ username: "root@example.com", email: "root@example.com", firstName: "Root" });
    userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: true });
    const invite = AdminOrganizationInvite.create(["ada@example.com", "grace+1@example.com"]);
    const admins = await service.within(tx).inviteAdmins({ organizationId: org.id, invite });

    // Action
    await service.finishCreate({ organization: { id: org.id, name: "Acme" }, admins, inviterUserId: inviter.id });

    // Assert
    expect(usageMeteringService.seatSyncs).toEqual([org.id]);
    expect(usageMeteringService.emitted).toEqual([[org.id, Meter.PamIdentities]]);
    const byRecipient = new Map(mailer.sent.map((mail) => [mail.recipients[0], mail]));
    expect(byRecipient.get("ada@example.com")).toMatchObject({
      template: SmtpTemplates.OrgAssignment,
      subjectLine: "You've been added to an Infisical organization",
      substitutions: {
        inviterFirstName: "Root",
        inviterUsername: "root@example.com",
        organizationName: "Acme",
        callback_url: `https://app.example.com/login?org_id=${org.id}`
      }
    });
    const invitation = byRecipient.get("grace+1@example.com");
    expect(invitation).toMatchObject({
      template: SmtpTemplates.OrgInvite,
      subjectLine: "Infisical organization invitation",
      substitutions: { inviterFirstName: "Root", organizationName: "Acme" }
    });
    const { callback_url: callbackUrl } = (invitation?.substitutions ?? {}) as { callback_url?: string };
    expect(callbackUrl).toMatch(
      new RegExp(
        `^https://app\\.example\\.com/signupinvite\\?token=.+&to=grace%2B1%40example\\.com&organization_id=${org.id}$`
      )
    );
  });
});

describe("InstanceOrganizationService.joinOrganization", () => {
  test("should make the admin an accepted admin of the organization", async () => {
    // Setup
    const { service, userStore, org, memberOf } = arrange();
    const admin = userStore.add({ username: "root@example.com", superAdmin: true });

    // Action
    const membership = await service.joinOrganization({ userId: admin.id, orgId: org.id });

    // Assert
    expect(membership).toMatchObject({ role: OrgMembershipRole.Admin, orgId: org.id });
    expect(membership).not.toHaveProperty("roles");
    expect(await memberOf(org.id, admin.id)).toMatchObject({ status: OrgMembershipStatus.Accepted });
  });

  test("should refuse an admin who is already a member", async () => {
    // Setup
    const { service, userStore, org } = arrange();
    const admin = userStore.add({ username: "root@example.com", superAdmin: true });
    await service.joinOrganization({ userId: admin.id, orgId: org.id });

    // Action
    const result = service.joinOrganization({ userId: admin.id, orgId: org.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: `You are already a part of the organization with ID ${org.id}` })
    );
  });

  test("should refuse an organization or an admin that does not exist", async () => {
    // Setup
    const { service, userStore, org } = arrange();
    const admin = userStore.add({ username: "root@example.com", superAdmin: true });
    const missingOrgId = randomUUID();

    // Action
    const missingOrg = service.joinOrganization({ userId: admin.id, orgId: missingOrgId });
    const missingAdmin = service.joinOrganization({ userId: randomUUID(), orgId: org.id });

    // Assert
    await expect(missingOrg).rejects.toThrow(
      new EntityNotFoundError({ message: `Could not organization with ID "${missingOrgId}"` })
    );
    await expect(missingAdmin).rejects.toThrow(
      new EntityNotFoundError({ message: "Could not find server admin user" })
    );
  });
});
