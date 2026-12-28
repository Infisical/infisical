import { describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { AppConnectionCredentialRotationStrategy } from "../models/credential-rotation/app-connection-credential-rotation-enums";
import { CredentialRotation } from "../models/credential-rotation/credential-rotation";
import { GatewayRoute } from "../models/gateway-route";
import { LdapConnectionMethod } from "../models/providers/ldap/ldap-connection-enums";
import { describeCredentialRotationStoreContract } from "../testing/credential-rotation-store-contract";
import { AppConnectionStore } from "./app-connection-store";
import { CredentialRotationStore } from "./credential-rotation-store";

const h = setupIntegration();

describeCredentialRotationStoreContract("CredentialRotationStore", async () => ({
  store: new CredentialRotationStore(poolStoreConnection(h.db)),
  connectionStore: new AppConnectionStore(poolStoreConnection(h.db)),
  newOrg: async () => (await h.factories.organization()).id
}));

describe("CredentialRotationStore reading a stored schedule that doesn't parse", () => {
  test("should treat the rotation as absent in every read", async () => {
    // Setup
    const rotations = new CredentialRotationStore(poolStoreConnection(h.db));
    const connections = new AppConnectionStore(poolStoreConnection(h.db));
    const orgId = (await h.factories.organization()).id;
    const connection = await connections.insert(
      AppConnection.create({
        name: "ldap",
        provider: AppConnectionProvider.LDAP,
        method: LdapConnectionMethod.SimpleBind,
        scope: ConnectionScope.of({ orgId }),
        route: GatewayRoute.of({}),
        encryptedCredentials: Buffer.from("{}"),
        encryptedConfiguration: null,
        isAutoRotationEnabled: true
      })
    );
    const rotation = await rotations.insert(
      CredentialRotation.create({
        connectionId: connection.id,
        strategy: AppConnectionCredentialRotationStrategy.LdapPassword,
        encryptedStrategyConfig: Buffer.from("config"),
        encryptedGeneratedCredentials: Buffer.from("generated"),
        rotationInterval: 7,
        rotateAtUtc: { hours: 3, minutes: 0 },
        now: new Date("2026-12-10T05:00:00.000Z"),
        timing: { isDevelopmentMode: false, isTestMode: false }
      })
    );
    await h
      .db(TableName.AppConnectionCredentialRotation)
      .where({ id: rotation.id })
      .update({ rotateAtUtc: JSON.stringify({ hours: 25 }) });

    // Action
    const byConnection = await rotations.findByConnectionId(connection.id);
    const byId = await rotations.findByIdWithConnection(rotation.id);
    const due = await rotations.listDue(new Date("2027-12-10T00:00:00.000Z"));
    const listing = await connections.listWithDetails({ orgId });

    // Assert
    expect(byConnection).toBeNull();
    expect(byId).toBeNull();
    expect(due.map(({ id }) => id)).not.toContain(rotation.id);
    expect(listing.map(({ connection: listed, rotation: shown }) => [listed.id, shown])).toEqual([
      [connection.id, null]
    ]);
  });
});
