import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { Meter, SeatUsage } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { crypto } from "@app/lib/crypto/cryptography";

import { AdminOrganizationInvite } from "../../models/admin-organization-invite";
import { TOrganizationMails } from "../dependencies";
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

class FakeOrganizationMails implements TOrganizationMails {
  readonly invites: Parameters<TOrganizationMails["sendOrgInvite"]>[0][] = [];

  readonly assignments: Parameters<TOrganizationMails["sendOrgAssignment"]>[0][] = [];

  // eslint-disable-next-line class-methods-use-this
  signupInviteUrl = (token: string, email: string, orgId: string) => `signup:${token}:${email}:${orgId}`;

  sendOrgInvite: TOrganizationMails["sendOrgInvite"] = async (mail) => {
    this.invites.push(mail);
  };

  sendOrgAssignment: TOrganizationMails["sendOrgAssignment"] = async (mail) => {
    this.assignments.push(mail);
  };
}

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
  const projectsService = new FakeProjectsService();
  const organizationMails = new FakeOrganizationMails();
  const service = new InstanceOrganizationService(
    organizations.organizationsService!,
    organizations.orgUserMembershipService!,
    accessControl.membershipService,
    accounts.userService,
    projectsService,
    accounts.inviteeAccountService,
    accounts.oneTimeTokenService,
    licenseService,
    usageMeteringService,
    organizationMails,
    { isCloud, isDevelopmentMode }
  );
  const org = actorOrg({ name: "Acme" });
  organizations.organizationStore.add(org);
  const memberOf = (orgId: string, userId: string) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.user(userId));
  const addOrg = (name: string) => {
    const added = actorOrg({ name });
    organizations.organizationStore.add(added);
    return added;
  };
  const addMember = async (
    orgId: string,
    user: Parameters<typeof accounts.userStore.add>[0],
    { role = OrgMembershipRole.Member as string, status = OrgMembershipStatus.Accepted } = {}
  ) => {
    const added = accounts.userStore.add(user);
    await organizations.orgUserMembershipService!.within(tx).addMember({
      orgId,
      actor: Actor.user(added.id),
      roles: [{ role, isTemporary: false }],
      customRoleIds: new Map(),
      status
    });
    return added;
  };
  return {
    ...accounts,
    organizations,
    accessControl,
    licenseService,
    usageMeteringService,
    projectsService,
    organizationMails,
    service,
    org,
    memberOf,
    addOrg,
    addMember
  };
};

describe("InstanceOrganizationService.listOrganizations", () => {
  test("should page root orgs by name with their member and project counts", async () => {
    // Setup
    const { service, org, addOrg, addMember, projectsService } = arrange();
    const beta = addOrg("Beta");
    await addMember(org.id, { username: "ada@example.com" }, { role: OrgMembershipRole.Admin });
    await addMember(org.id, { username: "bob@example.com" }, { status: OrgMembershipStatus.Invited });
    projectsService.countOrgProjects = async () => [{ orgId: org.id, count: 4 }];

    // Action
    const page = await service.listOrganizations({ limit: 10, offset: 0 });
    const second = await service.listOrganizations({ limit: 1, offset: 1 });

    // Assert
    expect(page).toEqual({
      totalCount: 2,
      organizations: [
        {
          id: org.id,
          name: "Acme",
          slug: `org-${org.id}`,
          memberCount: 2,
          projectCount: 4,
          hasAcceptedAdmin: true,
          isMember: false
        },
        {
          id: beta.id,
          name: "Beta",
          slug: `org-${beta.id}`,
          memberCount: 0,
          projectCount: 0,
          hasAcceptedAdmin: false,
          isMember: false
        }
      ]
    });
    expect(second.organizations.map((listed) => listed.id)).toEqual([beta.id]);
    expect(second.totalCount).toBe(2);
  });

  test("should not count a ghost user as a member or as the org's accepted admin", async () => {
    // Setup
    const { service, org, addMember } = arrange();
    await addMember(org.id, { username: "sudo@infisical.com", isGhost: true }, { role: OrgMembershipRole.Admin });
    await addMember(org.id, { username: "ada@example.com" });

    // Action
    const { organizations } = await service.listOrganizations({ limit: 10, offset: 0 });

    // Assert
    expect(organizations[0]).toMatchObject({ memberCount: 1, hasAcceptedAdmin: false });
  });

  test("should not treat an admin who has not accepted the invitation as an accepted admin", async () => {
    // Setup
    const { service, org, addMember } = arrange();
    await addMember(
      org.id,
      { username: "ada@example.com" },
      { role: OrgMembershipRole.Admin, status: OrgMembershipStatus.Invited }
    );

    // Action
    const { organizations } = await service.listOrganizations({ limit: 10, offset: 0 });

    // Assert
    expect(organizations[0]).toMatchObject({ memberCount: 1, hasAcceptedAdmin: false });
  });

  test("should mark only the orgs the viewer is a member of", async () => {
    // Setup
    const { service, org, addOrg, addMember } = arrange();
    const beta = addOrg("Beta");
    const viewer = await addMember(beta.id, { username: "root@example.com", superAdmin: true });

    // Action
    const { organizations } = await service.listOrganizations({ limit: 10, offset: 0, viewerUserId: viewer.id });

    // Assert
    expect(organizations.map((listed) => [listed.id, listed.isMember])).toEqual([
      [org.id, false],
      [beta.id, true]
    ]);
  });
});

describe("InstanceOrganizationService.listOrganizationMembers", () => {
  test("should list the org's user members with their role and status, ghosts left out", async () => {
    // Setup
    const { service, org, addOrg, addMember, memberOf } = arrange();
    const ada = await addMember(
      org.id,
      { username: "ada@example.com", email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" },
      { role: OrgMembershipRole.Admin }
    );
    const bob = await addMember(org.id, { username: "bob@example.com" }, { status: OrgMembershipStatus.Invited });
    await addMember(org.id, { username: "sudo@infisical.com", isGhost: true }, { role: OrgMembershipRole.Admin });
    await addMember(addOrg("Beta").id, { username: "eve@example.com" });

    // Action
    const members = await service.listOrganizationMembers(org.id);

    // Assert
    expect(members).toHaveLength(2);
    expect(members.find((member) => member.user.id === ada.id)).toEqual({
      user: {
        id: ada.id,
        email: "ada@example.com",
        username: "ada@example.com",
        firstName: "Ada",
        lastName: "Lovelace"
      },
      membershipId: (await memberOf(org.id, ada.id))?.id,
      status: OrgMembershipStatus.Accepted,
      role: OrgMembershipRole.Admin,
      roleId: null
    });
    expect(members.find((member) => member.user.id === bob.id)).toMatchObject({
      status: OrgMembershipStatus.Invited,
      role: OrgMembershipRole.Member
    });
  });

  test("should refuse an org that does not exist", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.listOrganizationMembers(randomUUID());

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
  });
});

describe("InstanceOrganizationService.authorizeMemberRemoval", () => {
  test("should return the role of another user's membership", async () => {
    // Setup
    const { service, org, addMember, memberOf, userStore } = arrange();
    const admin = userStore.add({ username: "root@example.com", superAdmin: true });
    const ada = await addMember(org.id, { username: "ada@example.com" }, { role: OrgMembershipRole.Admin });
    const membershipId = (await memberOf(org.id, ada.id))!.id;

    // Action
    const asUser = await service.authorizeMemberRemoval({
      organizationId: org.id,
      membershipId,
      removedByUserId: admin.id
    });
    const asIdentity = await service.authorizeMemberRemoval({ organizationId: org.id, membershipId });

    // Assert
    expect(asUser).toEqual({ role: OrgMembershipRole.Admin });
    expect(asIdentity).toEqual({ role: OrgMembershipRole.Admin });
  });

  test("should return the role of a machine identity's membership", async () => {
    // Setup
    const { service, org, organizations, accessControl } = arrange();
    const identity = Actor.identity(randomUUID());
    await organizations.orgUserMembershipService!.within(tx).addMember({
      orgId: org.id,
      actor: identity,
      roles: [{ role: OrgMembershipRole.Member, isTemporary: false }],
      customRoleIds: new Map()
    });
    const membership = await accessControl.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: org.id },
      identity
    );

    // Action
    const result = service.authorizeMemberRemoval({
      organizationId: org.id,
      membershipId: membership!.id,
      removedByUserId: randomUUID()
    });

    // Assert
    await expect(result).resolves.toEqual({ role: OrgMembershipRole.Member });
  });

  test("should accept the org id in uppercase", async () => {
    // Setup
    const { service, org, addMember, memberOf } = arrange();
    const ada = await addMember(org.id, { username: "ada@example.com" }, { role: OrgMembershipRole.Admin });
    const membershipId = (await memberOf(org.id, ada.id))!.id;

    // Action
    const result = service.authorizeMemberRemoval({
      organizationId: org.id.toUpperCase(),
      membershipId,
      removedByUserId: randomUUID()
    });

    // Assert
    await expect(result).resolves.toEqual({ role: OrgMembershipRole.Admin });
  });

  test("should refuse an admin removing their own membership", async () => {
    // Setup
    const { service, org, addMember, memberOf } = arrange();
    const admin = await addMember(org.id, { username: "root@example.com", superAdmin: true });
    const membershipId = (await memberOf(org.id, admin.id))!.id;

    // Action
    const result = service.authorizeMemberRemoval({ organizationId: org.id, membershipId, removedByUserId: admin.id });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow(
      "You cannot remove yourself from the organization from the instance management panel."
    );
  });

  test("should not find a membership that is missing or belongs to another org", async () => {
    // Setup
    const { service, org, addOrg, addMember, memberOf } = arrange();
    const beta = addOrg("Beta");
    const eve = await addMember(beta.id, { username: "eve@example.com" });
    const elsewhere = (await memberOf(beta.id, eve.id))!.id;

    // Action
    const missing = service.authorizeMemberRemoval({
      organizationId: org.id,
      membershipId: randomUUID(),
      removedByUserId: randomUUID()
    });
    const otherOrg = service.authorizeMemberRemoval({
      organizationId: org.id,
      membershipId: elsewhere,
      removedByUserId: randomUUID()
    });
    const asIdentity = service.authorizeMemberRemoval({ organizationId: org.id, membershipId: randomUUID() });

    // Assert
    await expect(missing).rejects.toMatchObject({
      name: "Organization Membership",
      message: "Organization membership not found"
    });
    await expect(otherOrg).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(asIdentity).rejects.toMatchObject({ name: "Membership Role", message: "Membership role not found" });
  });
});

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
    const { service, userStore, usageMeteringService, organizationMails, org } = arrange();
    const inviter = userStore.add({ username: "root@example.com", email: "root@example.com", firstName: "Root" });
    userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: true });
    const invite = AdminOrganizationInvite.create(["ada@example.com", "grace+1@example.com"]);
    const admins = await service.within(tx).inviteAdmins({ organizationId: org.id, invite });

    // Action
    await service.finishCreate({ organization: { id: org.id, name: "Acme" }, admins, inviterUserId: inviter.id });

    // Assert
    expect(usageMeteringService.seatSyncs).toEqual([org.id]);
    expect(usageMeteringService.emitted).toEqual([[org.id, Meter.PamIdentities]]);
    expect(organizationMails.assignments).toMatchObject([
      {
        recipient: "ada@example.com",
        inviter: { firstName: "Root", email: "root@example.com" },
        organization: { id: org.id, name: "Acme" }
      }
    ]);
    expect(organizationMails.invites).toMatchObject([
      { recipient: "grace+1@example.com", inviter: { firstName: "Root" }, organizationName: "Acme" }
    ]);
    expect(organizationMails.invites[0].callbackUrl).toMatch(/^signup:[^:]+:grace\+1@example\.com:/);
  });

  test("should name no inviter when a machine identity created the org, and mail the rest when one mail fails", async () => {
    // Setup
    const { service, userStore, organizationMails, org } = arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: true });
    const invite = AdminOrganizationInvite.create(["ada@example.com", "grace@example.com"]);
    const admins = await service.within(tx).inviteAdmins({ organizationId: org.id, invite });
    organizationMails.sendOrgAssignment = async () => {
      throw new Error("SMTP is down");
    };

    // Action
    await service.finishCreate({ organization: { id: org.id, name: "Acme" }, admins });

    // Assert
    expect(organizationMails.invites).toMatchObject([{ recipient: "grace@example.com", inviter: null }]);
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
