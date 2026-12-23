import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { buildUserAccounts } from "../../testing/build-user-accounts";

const arrange = ({ userManagement = true }: { userManagement?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const licenseService = new FakeLicenseService();
  licenseService.instance = {
    ...licenseService.instance,
    features: { ...licenseService.instance.features, instanceUserManagement: userManagement }
  };
  return buildUserAccounts({ ...accessControl, orgPermissionService, licenseService });
};

describe("ServerAdminService.listUsers", () => {
  test("should page through the users matching the search, with the total", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com" });
    userStore.add({ username: "adam@example.com", email: "adam@example.com" });
    // Named, since the default last name is a random id that can contain "ada".
    userStore.add({ username: "grace@example.com", email: "grace@example.com", lastName: "Hopper" });

    // Action
    const page = await serverAdminService.listUsers({ limit: 1, offset: 1, searchTerm: "ada", adminsOnly: false });

    // Assert
    expect(page.total).toBe(2);
    expect(page.users.map((user) => user.username)).toEqual(["adam@example.com"]);
  });

  test("should list only server admins when asked", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    userStore.add({ username: "ada@example.com", superAdmin: true });
    userStore.add({ username: "grace@example.com", superAdmin: false });

    // Action
    const page = await serverAdminService.listUsers({ limit: 20, offset: 0, searchTerm: "", adminsOnly: true });

    // Assert
    expect(page.users.map((user) => user.username)).toEqual(["ada@example.com"]);
    expect(page.total).toBe(1);
  });
});

describe("ServerAdminService.grantServerAdmin", () => {
  test("should make the user a server admin", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    const user = userStore.add({ superAdmin: false });

    // Action
    await serverAdminService.grantServerAdmin(user.id);

    // Assert
    expect(userStore.row(user.id)?.superAdmin).toBe(true);
  });

  test("should refuse without the instance user management entitlement", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange({ userManagement: false });
    const user = userStore.add({ superAdmin: false });

    // Action
    const result = serverAdminService.grantServerAdmin(user.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Failed to grant server admin access to user due to plan restriction. Upgrade to Infisical's Pro plan."
    );
    expect(userStore.row(user.id)?.superAdmin).toBe(false);
  });

  test("should leave a user that doesn't exist as it is", async () => {
    // Setup
    const { serverAdminService } = arrange();

    // Action
    const result = serverAdminService.grantServerAdmin("00000000-0000-0000-0000-000000000000");

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});

describe("ServerAdminService.revokeServerAdmin", () => {
  test("should remove a server admin while another remains", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    const user = userStore.add({ superAdmin: true });
    userStore.add({ superAdmin: true });

    // Action
    const revoked = await serverAdminService.revokeServerAdmin(user.id);

    // Assert
    expect(revoked.isServerAdmin).toBe(false);
    expect(userStore.row(user.id)?.superAdmin).toBe(false);
  });

  test("should refuse to remove the only server admin", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    const user = userStore.add({ superAdmin: true });

    // Action
    const result = serverAdminService.revokeServerAdmin(user.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Cannot remove the only server admin on this instance. Add another server admin to remove status for this user."
    );
    expect(userStore.row(user.id)?.superAdmin).toBe(true);
  });

  test("should allow revoking a user that isn't a server admin when only one admin exists", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    userStore.add({ superAdmin: true });
    const user = userStore.add({ superAdmin: false });

    // Action
    const revoked = await serverAdminService.revokeServerAdmin(user.id);

    // Assert
    expect(revoked.isServerAdmin).toBe(false);
  });

  test("should answer a user that doesn't exist with not found", async () => {
    // Setup
    const { serverAdminService } = arrange();

    // Action
    const result = serverAdminService.revokeServerAdmin("00000000-0000-0000-0000-000000000000");

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toMatchObject({ name: "User", message: "User not found" });
  });
});

describe("ServerAdminService.isAddressTaken", () => {
  test("should match the address as a username or as an email, whichever is asked", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();
    userStore.add({ username: "ada", email: "ada@example.com" });

    // Action
    const byUsername = await serverAdminService.isAddressTaken({ address: "ada@example.com", matchOn: "username" });
    const byEmail = await serverAdminService.isAddressTaken({ address: "ada@example.com", matchOn: "email" });

    // Assert
    expect(byUsername).toBe(false);
    expect(byEmail).toBe(true);
  });
});

describe("ServerAdminService.within.createFirstAdmin", () => {
  const account = { email: "ada@example.com", firstName: "Ada", hashedPassword: "hash" };

  test("should store a verified, accepted server admin who signs in by email", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();

    // Action
    const admin = await serverAdminService.within({} as never).createFirstAdmin({
      ...account,
      withKeyPlaceholder: false
    });

    // Assert
    expect(admin.toJSON()).toMatchObject({
      username: "ada@example.com",
      email: "ada@example.com",
      firstName: "Ada",
      lastName: null,
      superAdmin: true,
      isAccepted: true,
      isEmailVerified: true,
      isGhost: false,
      authMethods: ["email"],
      hashedPassword: "hash"
    });
    expect(await userStore.findById(admin.id)).not.toBeNull();
    expect(userStore.hasKeyRow(admin.id)).toBe(false);
  });

  test("should add the empty key row when asked", async () => {
    // Setup
    const { serverAdminService, userStore } = arrange();

    // Action
    const admin = await serverAdminService.within({} as never).createFirstAdmin({
      ...account,
      withKeyPlaceholder: true
    });

    // Assert
    expect(userStore.hasKeyRow(admin.id)).toBe(true);
  });
});
