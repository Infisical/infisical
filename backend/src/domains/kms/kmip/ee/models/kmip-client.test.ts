import { PermissionDeniedError } from "@app/domains/lib/errors";

import { KmipClient, KmipPermission } from "./kmip-client";

const newClient = (permissions: KmipPermission[]) =>
  KmipClient.create({ projectId: "project-id", name: "vcenter", permissions });

const refusal = (action: () => void): unknown => {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("KmipClient.assertCan", () => {
  test.each([
    [KmipPermission.Create, "create"],
    [KmipPermission.Locate, "locate"],
    [KmipPermission.Get, "get"],
    [KmipPermission.GetAttributes, "get attributes"],
    [KmipPermission.Activate, "activate"],
    [KmipPermission.Revoke, "revoke"],
    [KmipPermission.Destroy, "destroy"],
    [KmipPermission.Register, "register"]
  ])("should refuse %s without the permission, naming the operation", (permission, operation) => {
    // Setup
    const others = Object.values(KmipPermission).filter((value) => value !== permission);
    const kmipClient = newClient(others);

    // Action
    const error = refusal(() => kmipClient.assertCan(permission));

    // Assert
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect((error as Error).message).toBe(`Client does not have sufficient permission to perform KMIP ${operation}`);
  });

  test("should allow every operation the client was granted", () => {
    // Setup
    const kmipClient = newClient(Object.values(KmipPermission));

    // Action
    const errors = Object.values(KmipPermission).map((permission) => refusal(() => kmipClient.assertCan(permission)));

    // Assert
    expect(errors.every((error) => error === undefined)).toBe(true);
  });

  test("should refuse every operation when the row holds no permissions", () => {
    // Setup
    const kmipClient = KmipClient.restore({ ...newClient([]).toJSON(), permissions: null });

    // Action
    const error = refusal(() => kmipClient.assertCan(KmipPermission.Get));

    // Assert
    expect(error).toBeInstanceOf(PermissionDeniedError);
  });
});
