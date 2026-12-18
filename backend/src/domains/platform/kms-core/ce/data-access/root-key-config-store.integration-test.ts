import { randomBytes } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { InternalRootKeyStatus, KMS_ROOT_CONFIG_UUID } from "../models/root-key-config";
import { describeRootKeyConfigStoreContract } from "../testing/root-key-config-store-contract";
import { RootKeyConfigStore } from "./root-key-config-store";

// The template database already holds the active root config row, and the table is instance-wide.
const h = setupIntegration({ freshDatabase: true });

describeRootKeyConfigStoreContract("RootKeyConfigStore", async () => {
  await h.db(TableName.KmsServerRootConfig).delete();
  return { store: new RootKeyConfigStore(poolStoreConnection(h.db)) };
});

describe("RootKeyConfigStore with rows written by the previous release", () => {
  test("should read a row inserted without the version and status columns as root key 1, active", async () => {
    // Setup
    await h.db(TableName.KmsServerRootConfig).delete();
    await h.db(TableName.KmsServerRootConfig).insert({
      id: KMS_ROOT_CONFIG_UUID,
      encryptedRootKey: randomBytes(60),
      encryptionStrategy: "SOFTWARE"
    } as never);
    const store = new RootKeyConfigStore(poolStoreConnection(h.db));

    // Action
    const found = await store.findById(KMS_ROOT_CONFIG_UUID);

    // Assert
    expect([found?.internalRootKeyVersion, found?.internalRootKeyStatus, found?.retiredAt]).toEqual([
      1,
      InternalRootKeyStatus.Active,
      null
    ]);
  });
});
