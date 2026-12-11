import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { buildUserAccounts } from "../../testing/build-user-accounts";
import { UserDeletedEventV1 } from "../helpers/user-events";

// Orgs in the org store and memberships in Access Control, which both the deletion reads and the login check use.
const arrangeDeletion = async () => {
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService, actorContextService, ssoSessionService, organizationsService } =
    buildOrganizations(accessControl);
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    organizationsService: organizationsService!
  });
  const me = accounts.userStore.add({ username: "ada@example.com" });
  const home = actorOrg();
  organizationStore.add(home);
  const actor = actorContext({ principal: userPrincipal({ id: me.id, username: me.username }), org: home });
  const join = (orgId: string, userId: string, role: string = OrgMembershipRole.Admin) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      status: OrgMembershipStatus.Accepted,
      roles: [{ role }]
    });
  const addOrg = async ({
    name,
    isMember = true,
    role = OrgMembershipRole.Admin,
    rootOrgId,
    ssoPolicy
  }: {
    name: string;
    isMember?: boolean;
    role?: string;
    rootOrgId?: string;
    ssoPolicy?: { authEnforced: boolean };
  }) => {
    const org = actorOrg({ name, ssoPolicy, ...(rootOrgId ? { rootOrgId, parentOrgId: rootOrgId } : {}) });
    organizationStore.add(org);
    if (isMember) await join(org.id, me.id, role);
    return { id: org.id, name };
  };
  const addOtherMember = async (orgId: string) => join(orgId, accounts.userStore.add().id, OrgMembershipRole.Member);
  const signInRow = (orgId: string) => ({
    orgId,
    status: OrgMembershipStatus.Accepted,
    isActive: true,
    lastLoginAuthMethod: null,
    updatedAt: new Date()
  });
  return {
    ...accounts,
    accessControl,
    organizationsService: organizationsService!,
    me,
    actor,
    addOrg,
    addOtherMember,
    signInRow
  };
};

describe("AccountDeletionService.getEligibility", () => {
  test("should list the orgs deleted with the account and ignore their admin orgs and sub-orgs", async () => {
    // Setup
    const { accountDeletionService, me, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    await addOrg({ name: "Acme Team", rootOrgId: acme.id });

    // Action
    const eligibility = await accountDeletionService.getEligibility(me.id);

    // Assert
    expect(eligibility).toEqual({
      canDelete: true,
      isOnlyServerAdmin: false,
      lastMemberOrganizations: [acme],
      lastAdminOrganizations: []
    });
  });

  test("should report the sub-orgs the user is the only admin of", async () => {
    // Setup
    const { accountDeletionService, me, addOrg, addOtherMember } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme", role: OrgMembershipRole.Member });
    await addOtherMember(acme.id);
    const team = await addOrg({ name: "Acme Team", rootOrgId: acme.id });

    // Action
    const eligibility = await accountDeletionService.getEligibility(me.id);

    // Assert
    expect(eligibility).toMatchObject({
      canDelete: false,
      lastMemberOrganizations: [],
      lastAdminOrganizations: [team]
    });
  });

  test("should not keep an org for a ghost member", async () => {
    // Setup
    const { accountDeletionService, userStore, accessControl, me, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: acme.id,
      actor: { userId: userStore.add({ isGhost: true }).id },
      status: OrgMembershipStatus.Accepted
    });

    // Action
    const eligibility = await accountDeletionService.getEligibility(me.id);

    // Assert
    expect(eligibility.lastMemberOrganizations).toEqual([acme]);
  });

  test("should flag the only server admin and nobody once there is another", async () => {
    // Setup
    const { accountDeletionService, userStore, me } = await arrangeDeletion();
    userStore.add({ id: me.id, username: me.username, superAdmin: true });
    const onlyAdmin = await accountDeletionService.getEligibility(me.id);
    userStore.add({ superAdmin: true });

    // Action
    const withAnotherAdmin = await accountDeletionService.getEligibility(me.id);

    // Assert
    expect(onlyAdmin).toMatchObject({ canDelete: false, isOnlyServerAdmin: true });
    expect(withAnotherAdmin).toMatchObject({ canDelete: true, isOnlyServerAdmin: false });
  });
});

describe("AccountDeletionService.authorizeSelfDeletion", () => {
  test("should return the confirmed orgs the current login can delete", async () => {
    // Setup
    const { accountDeletionService, actor, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    const beta = await addOrg({ name: "Beta" });

    // Action
    const orgs = await accountDeletionService.authorizeSelfDeletion({
      actor,
      lastMemberOrganizationIds: [beta.id, acme.id]
    });

    // Assert
    expect(orgs.sort((a, b) => a.name.localeCompare(b.name))).toEqual([acme, beta]);
  });

  test("should refuse without confirmed organizations and name them", async () => {
    // Setup
    const { accountDeletionService, actor, addOrg } = await arrangeDeletion();
    await addOrg({ name: "Acme" });

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({ actor });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/last member of the organization 'Acme'/);
  });

  test("should refuse confirmed organizations that changed since the user looked", async () => {
    // Setup
    const { accountDeletionService, actor, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    await addOrg({ name: "Beta" });

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [acme.id] });

    // Assert
    await expect(result).rejects.toThrow(/have changed.*('Acme', 'Beta'|'Beta', 'Acme').*nothing was deleted/);
  });

  test("should refuse the only server admin", async () => {
    // Setup
    const { accountDeletionService, userStore, me, actor } = await arrangeDeletion();
    userStore.add({ id: me.id, username: me.username, superAdmin: true });

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({ actor });

    // Assert
    await expect(result).rejects.toThrow(/only server admin/);
  });

  test("should refuse the only admin of an org with other members", async () => {
    // Setup
    const { accountDeletionService, actor, addOrg, addOtherMember } = await arrangeDeletion();
    const beta = await addOrg({ name: "Beta" });
    await addOtherMember(beta.id);

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({ actor });

    // Assert
    await expect(result).rejects.toThrow(/only admin of the organization 'Beta'/);
  });

  test("should refuse when the login does not satisfy an org's SSO, naming the org and the reason", async () => {
    // Setup
    const { accountDeletionService, actor, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    const beta = await addOrg({ name: "Beta", ssoPolicy: { authEnforced: true } });

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({
      actor,
      lastMemberOrganizationIds: [acme.id, beta.id]
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow(
      /cannot delete the organization 'Beta'.*your organization's SSO.*nothing was deleted/
    );
  });

  test("should refuse an org the login holds no permission in, with the permission's message", async () => {
    // Setup
    const { accountDeletionService, accessControl, actor, addOrg, signInRow } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme", isMember: false });
    // A membership the deletion read saw, removed before the login check.
    vi.spyOn(accessControl.membershipService, "listUserOrgMemberships").mockResolvedValue([signInRow(acme.id)]);

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [acme.id] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow(/^Your current login cannot delete the organization 'Acme': .+ nothing was/);
  });

  test("should pass on an org that no longer exists as not found", async () => {
    // Setup
    const { accountDeletionService, accessControl, organizationsService, actor, signInRow } = await arrangeDeletion();
    const goneId = "00000000-0000-0000-0000-000000000000";
    // An org the deletion read saw, deleted before the login check.
    vi.spyOn(accessControl.membershipService, "listUserOrgMemberships").mockResolvedValue([signInRow(goneId)]);
    vi.spyOn(organizationsService, "listRootOrgTrees").mockResolvedValue([
      { id: goneId, name: "Gone", orgIds: [goneId] }
    ]);

    // Action
    const result = accountDeletionService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [goneId] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("AccountDeletionService.authorizeAdminDeletion", () => {
  test("should refuse deleting the only server admin alone and allow it once another exists", async () => {
    // Setup
    const { accountDeletionService, userStore } = await arrangeDeletion();
    const admin = userStore.add({ superAdmin: true });
    const refused = accountDeletionService.authorizeAdminDeletion({ userId: admin.id });
    await expect(refused).rejects.toThrow(/Add another server admin to delete this user/);
    userStore.add({ superAdmin: true });

    // Action
    const allowed = accountDeletionService.authorizeAdminDeletion({ userId: admin.id });

    // Assert
    await expect(allowed).resolves.toBeUndefined();
  });

  test("should refuse deleting every server admin at once, also when the instance has none", async () => {
    // Setup
    const { accountDeletionService, userStore, me } = await arrangeDeletion();
    const noAdmins = accountDeletionService.authorizeAdminDeletion({ userIds: [me.id] });
    await expect(noAdmins).rejects.toThrow(/Instance must have at least one server admin/);
    const admin = userStore.add({ superAdmin: true });

    // Action
    const result = accountDeletionService.authorizeAdminDeletion({ userIds: [admin.id, me.id] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(accountDeletionService.authorizeAdminDeletion({ userIds: [me.id] })).resolves.toBeUndefined();
  });
});

describe("AccountDeletionService.within", () => {
  test("should delete the users that exist, return their rows and announce each in the caller's transaction", async () => {
    // Setup
    const { accountDeletionService, userStore, eventEmitterService, me } = await arrangeDeletion();
    const other = userStore.add();
    const tx = {} as never;

    // Action
    const deleted = await accountDeletionService
      .within(tx)
      .deleteUsers([me.id, "00000000-0000-0000-0000-000000000000"]);

    // Assert
    expect(deleted.map((user) => user.id)).toEqual([me.id]);
    expect(userStore.row(me.id)).toBeUndefined();
    expect(userStore.row(other.id)).toBeDefined();
    expect(eventEmitterService.emittedInTransaction).toEqual([
      { tx, events: [expect.objectContaining({ type: UserDeletedEventV1.type, data: { userId: me.id } })] }
    ]);
  });

  test("should announce nothing when no user was deleted", async () => {
    // Setup
    const { accountDeletionService, eventEmitterService } = await arrangeDeletion();

    // Action
    await accountDeletionService.within({} as never).deleteUsers(["00000000-0000-0000-0000-000000000000"]);

    // Assert
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should delete the other accounts holding the email and lowercase the user's username", async () => {
    // Setup
    const { accountDeletionService, userStore, eventEmitterService } = await arrangeDeletion();
    const mine = userStore.add({ email: "Dup@example.com", username: "Dup@Example.com" });
    const duplicate = userStore.add({ email: "Dup@example.com", username: "dup-other" });
    const unrelated = userStore.add({ email: "dup@example.com", username: "dup-lower" });

    // Action
    const removed = await accountDeletionService
      .within({} as never)
      .removeDuplicateAccounts({ userId: mine.id, email: "Dup@example.com" });

    // Assert
    expect(removed).toEqual([duplicate.id]);
    expect(eventEmitterService.emitted).toEqual([
      expect.objectContaining({ type: UserDeletedEventV1.type, data: { userId: duplicate.id } })
    ]);
    expect(userStore.row(mine.id)?.username).toBe("dup@example.com");
    expect([userStore.row(duplicate.id), userStore.row(unrelated.id)?.id]).toEqual([undefined, unrelated.id]);
  });

  test("should change nothing when the user has no duplicate or does not hold the email", async () => {
    // Setup
    const { accountDeletionService, userStore } = await arrangeDeletion();
    const alone = userStore.add({ email: "alone@example.com", username: "Alone@example.com" });
    const holder = userStore.add({ email: "held@example.com", username: "held-1" });
    const outsider = userStore.add({ email: "other@example.com", username: "Other" });

    // Action
    const results = await Promise.all([
      accountDeletionService
        .within({} as never)
        .removeDuplicateAccounts({ userId: alone.id, email: "alone@example.com" }),
      accountDeletionService
        .within({} as never)
        .removeDuplicateAccounts({ userId: outsider.id, email: "held@example.com" })
    ]);

    // Assert
    expect(results).toEqual([[], []]);
    expect([userStore.row(alone.id)?.username, userStore.row(holder.id)?.id]).toEqual(["Alone@example.com", holder.id]);
  });
});
