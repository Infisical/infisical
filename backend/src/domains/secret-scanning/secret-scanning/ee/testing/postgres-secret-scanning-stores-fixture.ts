import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection, TStoreConnection } from "@app/domains/lib/data-access";
import type { TIntegration } from "@app/domains/lib/testing/integration";

import { DataSourceStore } from "../data-access/data-source-store";
import { FindingStore } from "../data-access/finding-store";
import { ResourceStore } from "../data-access/resource-store";
import { ScanConfigStore } from "../data-access/scan-config-store";
import { ScanStore } from "../data-access/scan-store";
import { TSecretScanningStores } from "../services/dependencies";
import { TSecretScanningStoresFixture } from "./secret-scanning-stores-fixture";

export const buildStores = (connection: TStoreConnection): TSecretScanningStores => ({
  dataSourceStore: new DataSourceStore(connection),
  resourceStore: new ResourceStore(connection),
  scanStore: new ScanStore(connection),
  findingStore: new FindingStore(connection),
  scanConfigStore: new ScanConfigStore(connection)
});

export const buildTransactionStores = (trx: Knex) => buildStores(singleStoreConnection(trx));

export const postgresSecretScanningStoresFixture = async (h: TIntegration): Promise<TSecretScanningStoresFixture> => ({
  stores: buildStores(poolStoreConnection(h.db, () => h.db)),
  newProject: async () => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id });
    return { projectId: project.id, orgId: org.id };
  },
  newConnectionId: async (orgId) => {
    const [connection] = await h
      .db(TableName.AppConnection)
      .insert({
        name: `connection-${randomUUID()}`,
        app: "github-radar",
        method: "github-app",
        encryptedCredentials: Buffer.from("{}"),
        orgId
      })
      .returning("id");
    return connection.id;
  },
  newUserId: async () => (await h.factories.user()).id,
  seed: {
    dataSource: async (record) => void (await h.db(TableName.SecretScanningDataSource).insert(record)),
    resource: async (record) => void (await h.db(TableName.SecretScanningResource).insert(record)),
    scan: async (record) => void (await h.db(TableName.SecretScanningScan).insert(record)),
    finding: async (record) => void (await h.db(TableName.SecretScanningFinding).insert(record)),
    location: async (record) => void (await h.db(TableName.SecretScanningFindingLocation).insert(record))
  },
  inTransaction: (work) => h.db.transaction((trx) => work(buildTransactionStores(trx)))
});
