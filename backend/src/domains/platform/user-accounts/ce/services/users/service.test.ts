import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { buildUserAccounts } from "../../testing/build-user-accounts";
import { UserDeletedEventV1 } from "../helpers/user-events";

const arrange = async ({ role = OrgMembershipRole.Admin }: { role?: string } = {}) => {
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService } = buildOrganizations(accessControl);
  const accounts = buildUserAccounts({ ...accessControl, orgPermissionService });
  const org = actorOrg();
  organizationStore.add(org);
  const me = accounts.userStore.add({ username: "ada@example.com" });
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId: me.id },
    roles: [{ role }]
  });
  const actor = actorContext({ principal: userPrincipal({ id: me.id, username: me.username }), org });
  return { ...accounts, accessControl, org, me, actor };
};

describe("UserService.getProfile", () => {
  test("should return the profile without the password hash", async () => {
    // Setup
    const { userService, userStore } = await arrange();
    const user = userStore.add({ hashedPassword: "hash" }, { publicKey: "public" });

    // Action
    const profile = await userService.getProfile(user.id);

    // Assert
    expect(profile).toMatchObject({ id: user.id, hashedPassword: null, publicKey: "public", encryptionVersion: 2 });
  });

  test("should refuse a user that does not exist with the legacy name", async () => {
    // Setup
    const { userService } = await arrange();

    // Action
    const result = userService.getProfile("00000000-0000-0000-0000-000000000000");

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toMatchObject({ name: "GetMe" });
  });
});

describe("UserService profile changes", () => {
  test("should rename the user", async () => {
    // Setup
    const { userService, userStore, me } = await arrange();

    // Action
    const user = await userService.rename({ userId: me.id, firstName: "Ada", lastName: "Lovelace" });

    // Assert
    expect([user.firstName, user.lastName]).toEqual(["Ada", "Lovelace"]);
    expect(userStore.row(me.id)).toMatchObject({ firstName: "Ada", lastName: "Lovelace" });
  });

  test("should clear the password when email sign-in is dropped", async () => {
    // Setup
    const { userService, userStore } = await arrange();
    const user = userStore.add({ hashedPassword: "hash", authMethods: [AuthMethod.EMAIL, AuthMethod.GOOGLE] });

    // Action
    await userService.changeAuthMethods({ userId: user.id, authMethods: [AuthMethod.GOOGLE] });

    // Assert
    expect(userStore.row(user.id)).toMatchObject({ authMethods: [AuthMethod.GOOGLE], hashedPassword: null });
  });

  test("should refuse an LDAP change and leave the row alone", async () => {
    // Setup
    const { userService, userStore } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.LDAP] });

    // Action
    const result = userService.changeAuthMethods({ userId: user.id, authMethods: [AuthMethod.EMAIL] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(userStore.row(user.id)?.authMethods).toEqual([AuthMethod.LDAP]);
  });
});

describe("UserService accounts and actions", () => {
  test("should list every account sharing the email with its direct orgs and mark the user's own", async () => {
    // Setup
    const { userService, userStore, accessControl, org } = await arrange();
    const mine = userStore.add({ email: "shared@example.com", username: "shared@example.com" });
    const other = userStore.add({ email: "shared@example.com", username: "Shared@example.com" });
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: org.id,
      actor: { userId: other.id },
      status: OrgMembershipStatus.Invited
    });
    const group = await accessControl.seed.group({ orgId: org.id });
    await accessControl.seed.groupMember({ groupId: group.id, userId: mine.id });
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: org.id,
      actor: { groupId: group.id }
    });

    // Action
    const accounts = await userService.listAccountsWithEmail({ userId: mine.id, email: "shared@example.com" });

    // Assert
    expect(accounts.map((account) => [account.id, account.isMyAccount, account.organizations])).toEqual([
      [mine.id, true, []],
      [other.id, false, [{ name: `org ${org.id}`, slug: `org-${org.id}` }]]
    ]);
  });

  test("should record an action once and return the first record again", async () => {
    // Setup
    const { userService, userActionStore, me } = await arrange();
    const first = await userService.recordAction({ userId: me.id, action: "first_login" });

    // Action
    const second = await userService.recordAction({ userId: me.id, action: "first_login" });

    // Assert
    expect(second).toEqual(first);
    expect(userActionStore.count()).toBe(1);
    expect(await userService.findAction({ userId: me.id, action: "first_login" })).toEqual(first);
  });
});

describe("UserService.listUserGroups", () => {
  test("should list the user's own groups in the org without a member permission", async () => {
    // Setup
    const { userService, accessControl, org, me, actor } = await arrange({ role: OrgMembershipRole.NoAccess });
    const group = await accessControl.seed.group({ orgId: org.id });
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: org.id,
      actor: { groupId: group.id },
      roles: [{ role: OrgMembershipRole.Member }]
    });
    await accessControl.seed.groupMember({ groupId: group.id, userId: me.id });

    // Action
    const groups = await userService.listUserGroups({ actor, username: me.username });

    // Assert
    expect(groups.map((found) => found.id)).toEqual([group.id]);
  });

  test("should refuse another user's groups without the member read permission", async () => {
    // Setup
    const { userService, userStore, actor } = await arrange({ role: OrgMembershipRole.NoAccess });
    const other = userStore.add();

    // Action
    const result = userService.listUserGroups({ actor, username: other.username });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse an unknown username with the legacy name", async () => {
    // Setup
    const { userService, actor } = await arrange();

    // Action
    const result = userService.listUserGroups({ actor, username: "nobody@example.com" });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "User with username 'nobody@example.com' not found",
      message: "The requested entity is not found"
    });
  });
});

describe("UserService.findUser", () => {
  test("should find a user by id, and nothing for one that does not exist", async () => {
    // Setup
    const { userService, me } = await arrange();

    // Action
    const [found, missing] = await Promise.all([
      userService.findUser(me.id),
      userService.findUser("00000000-0000-0000-0000-000000000000")
    ]);

    // Assert
    expect(found?.username).toBe("ada@example.com");
    expect(missing).toBeNull();
  });
});

describe("UserService.listUsersByIds", () => {
  test("should list the users by id, leaving out ghosts and ids that don't exist", async () => {
    // Setup
    const { userService, userStore, me } = await arrange();
    const ghost = userStore.add({ isGhost: true });

    // Action
    const users = await userService.listUsersByIds([me.id, ghost.id, "00000000-0000-0000-0000-000000000000"]);

    // Assert
    expect(users.map(({ id }) => id)).toEqual([me.id]);
  });
});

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

describe("UserService.getEligibility", () => {
  test("should list the orgs deleted with the account and ignore their admin orgs and sub-orgs", async () => {
    // Setup
    const { userService, me, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    await addOrg({ name: "Acme Team", rootOrgId: acme.id });

    // Action
    const eligibility = await userService.getEligibility(me.id);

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
    const { userService, me, addOrg, addOtherMember } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme", role: OrgMembershipRole.Member });
    await addOtherMember(acme.id);
    const team = await addOrg({ name: "Acme Team", rootOrgId: acme.id });

    // Action
    const eligibility = await userService.getEligibility(me.id);

    // Assert
    expect(eligibility).toMatchObject({
      canDelete: false,
      lastMemberOrganizations: [],
      lastAdminOrganizations: [team]
    });
  });

  test("should not keep an org for a ghost member", async () => {
    // Setup
    const { userService, userStore, accessControl, me, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: acme.id,
      actor: { userId: userStore.add({ isGhost: true }).id },
      status: OrgMembershipStatus.Accepted
    });

    // Action
    const eligibility = await userService.getEligibility(me.id);

    // Assert
    expect(eligibility.lastMemberOrganizations).toEqual([acme]);
  });

  test("should flag the only server admin and nobody once there is another", async () => {
    // Setup
    const { userService, userStore, me } = await arrangeDeletion();
    userStore.add({ id: me.id, username: me.username, superAdmin: true });
    const onlyAdmin = await userService.getEligibility(me.id);
    userStore.add({ superAdmin: true });

    // Action
    const withAnotherAdmin = await userService.getEligibility(me.id);

    // Assert
    expect(onlyAdmin).toMatchObject({ canDelete: false, isOnlyServerAdmin: true });
    expect(withAnotherAdmin).toMatchObject({ canDelete: true, isOnlyServerAdmin: false });
  });
});

describe("UserService.authorizeSelfDeletion", () => {
  test("should return the confirmed orgs the current login can delete", async () => {
    // Setup
    const { userService, actor, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    const beta = await addOrg({ name: "Beta" });

    // Action
    const orgs = await userService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [beta.id, acme.id] });

    // Assert
    expect(orgs.sort((a, b) => a.name.localeCompare(b.name))).toEqual([acme, beta]);
  });

  test("should refuse without confirmed organizations and name them", async () => {
    // Setup
    const { userService, actor, addOrg } = await arrangeDeletion();
    await addOrg({ name: "Acme" });

    // Action
    const result = userService.authorizeSelfDeletion({ actor });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/last member of the organization 'Acme'/);
  });

  test("should refuse confirmed organizations that changed since the user looked", async () => {
    // Setup
    const { userService, actor, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    await addOrg({ name: "Beta" });

    // Action
    const result = userService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [acme.id] });

    // Assert
    await expect(result).rejects.toThrow(/have changed.*('Acme', 'Beta'|'Beta', 'Acme').*nothing was deleted/);
  });

  test("should refuse the only server admin", async () => {
    // Setup
    const { userService, userStore, me, actor } = await arrangeDeletion();
    userStore.add({ id: me.id, username: me.username, superAdmin: true });

    // Action
    const result = userService.authorizeSelfDeletion({ actor });

    // Assert
    await expect(result).rejects.toThrow(/only server admin/);
  });

  test("should refuse the only admin of an org with other members", async () => {
    // Setup
    const { userService, actor, addOrg, addOtherMember } = await arrangeDeletion();
    const beta = await addOrg({ name: "Beta" });
    await addOtherMember(beta.id);

    // Action
    const result = userService.authorizeSelfDeletion({ actor });

    // Assert
    await expect(result).rejects.toThrow(/only admin of the organization 'Beta'/);
  });

  test("should refuse when the login does not satisfy an org's SSO, naming the org and the reason", async () => {
    // Setup
    const { userService, actor, addOrg } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme" });
    const beta = await addOrg({ name: "Beta", ssoPolicy: { authEnforced: true } });

    // Action
    const result = userService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [acme.id, beta.id] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow(
      /cannot delete the organization 'Beta'.*your organization's SSO.*nothing was deleted/
    );
  });

  test("should refuse an org the login holds no permission in, with the permission's message", async () => {
    // Setup
    const { userService, accessControl, actor, addOrg, signInRow } = await arrangeDeletion();
    const acme = await addOrg({ name: "Acme", isMember: false });
    // A membership the deletion read saw, removed before the login check.
    vi.spyOn(accessControl.membershipService, "listUserOrgMemberships").mockResolvedValue([signInRow(acme.id)]);

    // Action
    const result = userService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [acme.id] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow(/^Your current login cannot delete the organization 'Acme': .+ nothing was/);
  });

  test("should pass on an org that no longer exists as not found", async () => {
    // Setup
    const { userService, accessControl, organizationsService, actor, signInRow } = await arrangeDeletion();
    const goneId = "00000000-0000-0000-0000-000000000000";
    // An org the deletion read saw, deleted before the login check.
    vi.spyOn(accessControl.membershipService, "listUserOrgMemberships").mockResolvedValue([signInRow(goneId)]);
    vi.spyOn(organizationsService, "listRootOrgTrees").mockResolvedValue([
      { id: goneId, name: "Gone", orgIds: [goneId] }
    ]);

    // Action
    const result = userService.authorizeSelfDeletion({ actor, lastMemberOrganizationIds: [goneId] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("UserService.authorizeAdminDeletion", () => {
  test("should refuse deleting the only server admin alone and allow it once another exists", async () => {
    // Setup
    const { userService, userStore } = await arrangeDeletion();
    const admin = userStore.add({ superAdmin: true });
    const refused = userService.authorizeAdminDeletion({ userId: admin.id });
    await expect(refused).rejects.toThrow(/Add another server admin to delete this user/);
    userStore.add({ superAdmin: true });

    // Action
    const allowed = userService.authorizeAdminDeletion({ userId: admin.id });

    // Assert
    await expect(allowed).resolves.toBeUndefined();
  });

  test("should refuse deleting every server admin at once, also when the instance has none", async () => {
    // Setup
    const { userService, userStore, me } = await arrangeDeletion();
    const noAdmins = userService.authorizeAdminDeletion({ userIds: [me.id] });
    await expect(noAdmins).rejects.toThrow(/Instance must have at least one server admin/);
    const admin = userStore.add({ superAdmin: true });

    // Action
    const result = userService.authorizeAdminDeletion({ userIds: [admin.id, me.id] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(userService.authorizeAdminDeletion({ userIds: [me.id] })).resolves.toBeUndefined();
  });
});

describe("UserService.within", () => {
  test("should delete the users that exist, return their rows and announce each in the caller's transaction", async () => {
    // Setup
    const { userService, userStore, eventEmitterService, me } = await arrangeDeletion();
    const other = userStore.add();
    const tx = {} as never;

    // Action
    const deleted = await userService.within(tx).deleteUsers([me.id, "00000000-0000-0000-0000-000000000000"]);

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
    const { userService, eventEmitterService } = await arrangeDeletion();

    // Action
    await userService.within({} as never).deleteUsers(["00000000-0000-0000-0000-000000000000"]);

    // Assert
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should delete the other accounts holding the email and lowercase the user's username", async () => {
    // Setup
    const { userService, userStore, eventEmitterService } = await arrangeDeletion();
    const mine = userStore.add({ email: "Dup@example.com", username: "Dup@Example.com" });
    const duplicate = userStore.add({ email: "Dup@example.com", username: "dup-other" });
    const unrelated = userStore.add({ email: "dup@example.com", username: "dup-lower" });

    // Action
    const removed = await userService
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
    const { userService, userStore } = await arrangeDeletion();
    const alone = userStore.add({ email: "alone@example.com", username: "Alone@example.com" });
    const holder = userStore.add({ email: "held@example.com", username: "held-1" });
    const outsider = userStore.add({ email: "other@example.com", username: "Other" });

    // Action
    const results = await Promise.all([
      userService.within({} as never).removeDuplicateAccounts({ userId: alone.id, email: "alone@example.com" }),
      userService.within({} as never).removeDuplicateAccounts({ userId: outsider.id, email: "held@example.com" })
    ]);

    // Assert
    expect(results).toEqual([[], []]);
    expect([userStore.row(alone.id)?.username, userStore.row(holder.id)?.id]).toEqual(["Alone@example.com", holder.id]);
  });
});
