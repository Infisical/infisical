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

describe("UserService.listAccountsWithEmail", () => {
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
