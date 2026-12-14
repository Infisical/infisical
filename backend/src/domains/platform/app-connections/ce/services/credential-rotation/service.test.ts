import { beforeEach, describe, expect, test, vi } from "vitest";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { LdapConnectionMethod } from "../../models/providers/ldap/ldap-connection-enums";
import { buildAppConnections } from "../../testing/build-app-connections";

const issueInitialCredentials = vi.fn();

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isRotationDevelopmentMode: false }) }));

vi.mock("../../clients/credential-rotation/ldap/ldap-credential-rotation-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../clients/credential-rotation/ldap/ldap-credential-rotation-fns")>()),
  ldapCredentialRotationProviderFactory: () => ({
    validateConnectionMethod: vi.fn(),
    issueInitialCredentials
  })
}));

const STORED_CREDENTIALS = JSON.stringify({ url: "ldaps://example.com" });

const build = () => {
  const built = buildAppConnections({
    gateway: { gatewayConnectionService: {} as never, gatewayRoutingService: {} as never }
  });
  const connection = built.state.seed({
    app: AppConnectionProvider.LDAP,
    orgId: "org-1",
    method: LdapConnectionMethod.SimpleBind,
    encryptedCredentials: Buffer.from(STORED_CREDENTIALS)
  });
  const createRotation = () =>
    built.transactionRunner.run(({ tx }) =>
      built.credentialRotationService.createRotation(
        { connectionId: connection.id, rotationInterval: 30, rotateAtUtc: { hours: 0, minutes: 0 } },
        tx
      )
    );
  return { ...built, connection, createRotation };
};

describe("createRotation", () => {
  beforeEach(() => {
    issueInitialCredentials.mockReset();
  });

  test("writes nothing when the provider fails to issue credentials", async () => {
    issueInitialCredentials.mockRejectedValue(new Error("LDAP bind failed"));
    const { state, connection, createRotation } = build();

    await expect(createRotation()).rejects.toThrow("LDAP bind failed");

    expect(state.connections.get(connection.id)?.encryptedCredentials.toString()).toBe(STORED_CREDENTIALS);
    expect(state.rotations.size).toBe(0);
  });

  test("stores the issued credentials and the schedule, and leaves revocation to the caller", async () => {
    const postCommitCallback = vi.fn();
    const updatedCredentials = { url: "ldaps://example.com", password: "new" };
    issueInitialCredentials.mockResolvedValue({
      strategyConfig: {},
      generatedCredentials: [],
      updatedCredentials,
      postCommitCallback
    });
    const { state, connection, createRotation } = build();

    const result = await createRotation();

    expect(JSON.parse(state.connections.get(connection.id)!.encryptedCredentials.toString())).toEqual(
      updatedCredentials
    );
    expect([...state.rotations.values()]).toMatchObject([{ connectionId: connection.id, rotationInterval: 30 }]);
    expect(result.postCommitCallback).toBe(postCommitCallback);
    expect(postCommitCallback).not.toHaveBeenCalled();
  });
});
