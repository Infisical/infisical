import { describe, expect, test } from "vitest";

import { AppConnection, TAppConnectionRecord } from "./app-connection";
import { AppConnectionProvider } from "./app-connection-enums";

const loaded = (route: Pick<TAppConnectionRecord, "gatewayId" | "gatewayPoolId">) =>
  AppConnection.restore({
    id: "conn-1",
    name: "vault",
    description: null,
    app: AppConnectionProvider.HCVault,
    method: "access-token",
    encryptedCredentials: Buffer.from("{}"),
    encryptedConfiguration: null,
    version: 2,
    orgId: "org-1",
    projectId: null,
    isPlatformManagedCredentials: false,
    isAutoRotationEnabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...route
  });

describe("reroute", () => {
  // Another update may have set the other target since this row was read, so it is cleared even when it reads null.
  test("selecting a gateway on a direct connection also writes the pool as null", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null });

    connection.reroute({ gatewayId: "gw-1" });

    expect(connection.pendingChanges()).toEqual({ gatewayId: "gw-1", gatewayPoolId: null });
  });

  test("selecting a pool on a direct connection also writes the gateway as null", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null });

    connection.reroute({ gatewayPoolId: "pool-1" });

    expect(connection.pendingChanges()).toEqual({ gatewayId: null, gatewayPoolId: "pool-1" });
  });

  test("clearing one target leaves the other alone", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: "pool-1" });

    connection.reroute({ gatewayId: null });

    expect(connection.pendingChanges()).toEqual({ gatewayId: null });
  });

  test("a request naming no target writes neither", () => {
    const connection = loaded({ gatewayId: "gw-1", gatewayPoolId: null });

    connection.reroute({});

    expect(connection.pendingChanges()).toEqual({});
  });
});
