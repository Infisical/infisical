import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnection, TAppConnectionRecord } from "./app-connection";
import { AppConnectionProvider } from "./app-connection-enums";
import { ConnectionScope } from "./connection-scope";
import { AppConnectionCredentialRotationStrategy } from "./credential-rotation/app-connection-credential-rotation-enums";
import { CredentialRotation } from "./credential-rotation/credential-rotation";
import { GatewayRoute } from "./gateway-route";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";

const loaded = (route: Partial<TAppConnectionRecord> & Pick<TAppConnectionRecord, "gatewayId" | "gatewayPoolId">) =>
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

  test("refuses a request naming both a gateway and a pool", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null });

    expect(() => connection.reroute({ gatewayId: "gw-1", gatewayPoolId: "pool-1" })).toThrow(
      "Cannot specify both a gateway and a gateway pool"
    );
    expect(connection.pendingChanges()).toEqual({});
  });

  test("moves a row stored with both targets onto the one requested", () => {
    const connection = loaded({ gatewayId: "gw-1", gatewayPoolId: "pool-1" });

    connection.reroute({ gatewayPoolId: "pool-2" });

    expect(connection.pendingChanges()).toEqual({ gatewayId: null, gatewayPoolId: "pool-2" });
  });

  test("a request naming no target writes neither", () => {
    const connection = loaded({ gatewayId: "gw-1", gatewayPoolId: null });

    connection.reroute({});

    expect(connection.pendingChanges()).toEqual({});
  });
});

describe("create", () => {
  test("refuses a route with both a gateway and a pool", () => {
    expect(() =>
      AppConnection.create({
        name: "vault",
        provider: AppConnectionProvider.HCVault,
        method: "access-token",
        scope: ConnectionScope.of({ orgId: "org-1" }),
        route: GatewayRoute.of({ gatewayId: "gw-1", gatewayPoolId: "pool-1" }),
        encryptedCredentials: Buffer.from("{}"),
        encryptedConfiguration: null
      })
    ).toThrow(RuleViolationError);
  });
});

describe("scope", () => {
  test("is the project for a project connection, and only the org for an org connection", () => {
    expect(loaded({ gatewayId: null, gatewayPoolId: null, projectId: "proj-1" }).scope).toEqual(
      ConnectionScope.of({ orgId: "org-1", projectId: "proj-1" })
    );
    expect(loaded({ gatewayId: null, gatewayPoolId: null }).scope).toEqual(ConnectionScope.of({ orgId: "org-1" }));
  });
});

describe("planReroute", () => {
  const kubernetes = (method: KubernetesConnectionMethod) =>
    loaded({ gatewayId: "gw-1", gatewayPoolId: null, app: AppConnectionProvider.Kubernetes, method, name: "cluster" });

  test("refuses to remove the gateway a method needs", () => {
    expect(() =>
      kubernetes(KubernetesConnectionMethod.GatewayServiceAccount).planReroute(GatewayRoute.of({}), {
        hasCredentials: false
      })
    ).toThrow("Kubernetes Connection 'cluster' uses the Gateway Service Account method");
  });

  test("asks for the credentials again when they go to the gateway and it changes", () => {
    const connection = kubernetes(KubernetesConnectionMethod.ServiceAccountToken);
    const moved = GatewayRoute.of({ gatewayId: "gw-2" });

    expect(() => connection.planReroute(moved, { hasCredentials: false })).toThrow("needs them again");
    expect(connection.planReroute(moved, { hasCredentials: true })).toEqual({
      validatesGatewayAsCredentials: false
    });
  });

  test("validates a new gateway as the credential of a connection that authenticates as it", () => {
    const connection = kubernetes(KubernetesConnectionMethod.GatewayServiceAccount);

    expect(connection.planReroute(GatewayRoute.of({ gatewayPoolId: "pool-1" }), { hasCredentials: false })).toEqual({
      validatesGatewayAsCredentials: true
    });
    expect(connection.planReroute(GatewayRoute.of({ gatewayId: "gw-1" }), { hasCredentials: false })).toEqual({
      validatesGatewayAsCredentials: false
    });
  });

  test("refuses to save when the route changed since the connection was read", () => {
    const connection = kubernetes(KubernetesConnectionMethod.ServiceAccountToken);

    expect(() => connection.assertRouteUnchangedIn(loaded({ gatewayId: "gw-2", gatewayPoolId: null }))).toThrow(
      "moved to another gateway or gateway pool while this update was being saved"
    );
    expect(() => connection.assertRouteUnchangedIn(loaded({ gatewayId: "gw-1", gatewayPoolId: null }))).not.toThrow();
  });
});

describe("credential management", () => {
  test("handing the credentials to the platform writes them and the flag together", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null });

    connection.handCredentialsToPlatform(Buffer.from("platform"));

    expect(connection.pendingChanges()).toEqual({
      encryptedCredentials: Buffer.from("platform"),
      isPlatformManagedCredentials: true
    });
  });

  test("platform managed credentials can't be taken back", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null, isPlatformManagedCredentials: true });

    expect(() => connection.keepCredentialsUserManaged()).toThrow(
      "Cannot update credentials or management status for platform managed connections"
    );
  });

  test("renaming doesn't touch credential management", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null });

    connection.describe({ name: "renamed", description: null });

    expect(connection.pendingChanges()).toEqual({ name: "renamed", description: null });
  });
});

describe("assertCredentialsForPlatform", () => {
  test("refuses to take credentials over without them", () => {
    expect(() =>
      AppConnection.assertCredentialsForPlatform({ hasCredentials: false, isPlatformManagedCredentials: true })
    ).toThrow("Credentials required to transition to platform managed credentials");
  });

  test("allows a request that sends them, or doesn't ask for a takeover", () => {
    expect(() =>
      AppConnection.assertCredentialsForPlatform({ hasCredentials: true, isPlatformManagedCredentials: true })
    ).not.toThrow();
    expect(() => AppConnection.assertCredentialsForPlatform({ hasCredentials: false })).not.toThrow();
  });
});

describe("pauseRotation and resumeRotation", () => {
  const TIMING = { isDevelopmentMode: false, isTestMode: false };
  const CREATED_AT = new Date("2026-12-10T05:00:00.000Z");
  const rotation = () =>
    CredentialRotation.create({
      connectionId: "conn-1",
      strategy: AppConnectionCredentialRotationStrategy.LdapPassword,
      encryptedStrategyConfig: Buffer.from("config"),
      encryptedGeneratedCredentials: Buffer.from("generated"),
      rotationInterval: 7,
      rotateAtUtc: { hours: 3, minutes: 0 },
      now: CREATED_AT,
      timing: TIMING
    });

  test("pausing turns off the flag and clears the next run together", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null, isAutoRotationEnabled: true });
    const running = rotation();

    connection.pauseRotation(running);

    expect(connection.pendingChanges()).toEqual({ isAutoRotationEnabled: false });
    expect(running.nextRotationAt).toBeNull();
  });

  test("resuming turns on the flag and sets the next run together", () => {
    const connection = loaded({ gatewayId: null, gatewayPoolId: null });
    const paused = rotation();
    connection.pauseRotation(paused);

    connection.resumeRotation(paused, {}, CREATED_AT, TIMING);

    expect(connection.isAutoRotationEnabled).toBe(true);
    expect(paused.nextRotationAt).not.toBeNull();
  });
});
