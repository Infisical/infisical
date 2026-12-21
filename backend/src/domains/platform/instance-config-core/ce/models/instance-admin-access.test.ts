import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";

import { InstanceAdminAccess } from "./instance-admin-access";

const user = (isSuperAdmin: boolean): TPrincipal => ({
  type: ActorType.USER,
  id: "user-1",
  username: "admin@example.com",
  email: "admin@example.com",
  authMethod: AuthMethod.EMAIL,
  isSuperAdmin
});

const identity = (isInstanceAdmin: boolean): TPrincipal => ({
  type: ActorType.IDENTITY,
  id: "identity-1",
  name: "ci",
  isInstanceAdmin
});

describe("InstanceAdminAccess.of", () => {
  test.each([
    ["a server admin user", user(true), true],
    ["any other user", user(false), false],
    ["an instance admin identity", identity(true), true],
    ["any other identity", identity(false), false],
    ["a gateway", { type: ActorType.GATEWAY, id: "gateway-1" } satisfies TPrincipal, false],
    ["an anonymous caller", undefined, false]
  ])("should say whether %s holds it", (_name, principal, expected) => {
    // Action
    const access = InstanceAdminAccess.of(principal);

    // Assert
    expect(access.isHeld).toBe(expected);
  });
});

describe("InstanceAdminAccess.assertHeld", () => {
  test("should refuse a caller who does not hold it", () => {
    // Action
    const check = () => InstanceAdminAccess.of(user(false)).assertHeld();

    // Assert
    expect(check).toThrow(PermissionDeniedError);
    expect(check).toThrow("Requires elevated super admin privileges");
  });

  test("should let an instance admin through", () => {
    // Action
    const check = () => InstanceAdminAccess.of(identity(true)).assertHeld();

    // Assert
    expect(check).not.toThrow();
  });
});

describe("InstanceAdminAccess.assertMayModifyIdentity", () => {
  test("should refuse a caller without it changing an instance admin identity", () => {
    // Action
    const check = () => InstanceAdminAccess.of(user(false)).assertMayModifyIdentity(true);

    // Assert
    expect(check).toThrow(PermissionDeniedError);
    expect(check).toThrow("You are attempting to modify an instance admin identity");
  });

  test.each([
    ["a caller without it changing an ordinary identity", user(false), false],
    ["an instance admin changing an instance admin identity", user(true), true]
  ])("should allow %s", (_name, principal, isInstanceAdminIdentity) => {
    // Action
    const check = () => InstanceAdminAccess.of(principal).assertMayModifyIdentity(isInstanceAdminIdentity);

    // Assert
    expect(check).not.toThrow();
  });
});
