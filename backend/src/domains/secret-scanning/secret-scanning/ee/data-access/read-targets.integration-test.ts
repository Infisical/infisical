import { randomUUID } from "node:crypto";

import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { OrderByDirection } from "@app/lib/types";

import {
  SecretScanningDataSource,
  SecretScanningFindingOrderBy,
  SecretScanningResourceOrderBy
} from "../models/secret-scanning-enums";
import { TSecretScanningStores } from "../services/dependencies";
import { buildStores } from "../testing/postgres-secret-scanning-stores-fixture";

const id = randomUUID();
const page = { orderDirection: OrderByDirection.ASC, offset: 0, limit: 1 };
const before = new Date(0);

type TRead = (stores: TSecretScanningStores) => Promise<unknown>;

// These decide what happens next from rows written a moment before.
const PRIMARY_READS: Record<string, TRead> = {
  "ScanStore.listStuck": ({ scanStore }) => scanStore.listStuck({ before, limit: 1 }),
  "ScanStore.listFullScansQueuedBefore": ({ scanStore }) => scanStore.listFullScansQueuedBefore({ before, limit: 1 }),
  "ScanStore.listForAlert": ({ scanStore }) =>
    scanStore.listForAlert({ projectId: id, dataSourceId: id, scanIds: [id] }),
  "FindingStore.countByScanId": ({ findingStore }) => findingStore.countByScanId(id),
  "FindingStore.countNewUnresolvedByScanId": ({ findingStore }) => findingStore.countNewUnresolvedByScanId(id),
  "FindingStore.listScannedLocations": ({ findingStore }) =>
    findingStore.listScannedLocations({ resourceId: id, fingerprints: ["a"] })
};

const REPLICA_READS: Record<string, TRead> = {
  "DataSourceStore.findById": ({ dataSourceStore }) => dataSourceStore.findById(id),
  "DataSourceStore.findByIdAndType": ({ dataSourceStore }) =>
    dataSourceStore.findByIdAndType({ id, type: SecretScanningDataSource.GitHub }),
  "DataSourceStore.findByName": ({ dataSourceStore }) => dataSourceStore.findByName({ projectId: id, name: "a" }),
  "DataSourceStore.findByConnectionId": ({ dataSourceStore }) => dataSourceStore.findByConnectionId(id),
  "DataSourceStore.findByGitHubInstallationId": ({ dataSourceStore }) =>
    dataSourceStore.findByGitHubInstallationId("1"),
  "DataSourceStore.listByProjectId": ({ dataSourceStore }) => dataSourceStore.listByProjectId({ projectId: id }),
  "DataSourceStore.listWithDetailsByProjectId": ({ dataSourceStore }) =>
    dataSourceStore.listWithDetailsByProjectId({ projectId: id }),
  "DataSourceStore.listByIds": ({ dataSourceStore }) => dataSourceStore.listByIds({ projectId: id, ids: [id] }),
  "DataSourceStore.findNamesInOrg": ({ dataSourceStore }) => dataSourceStore.findNamesInOrg({ orgId: id, ids: [id] }),
  "ResourceStore.findById": ({ resourceStore }) => resourceStore.findById(id),
  "ResourceStore.findInDataSource": ({ resourceStore }) => resourceStore.findInDataSource({ dataSourceId: id, id }),
  "ResourceStore.listByDataSourceId": ({ resourceStore }) => resourceStore.listByDataSourceId(id),
  "ResourceStore.searchWithDetails": ({ resourceStore }) =>
    resourceStore.searchWithDetails({
      dataSourceId: id,
      filter: { ...page, orderBy: SecretScanningResourceOrderBy.Name }
    }),
  "ScanStore.findById": ({ scanStore }) => scanStore.findById(id),
  "ScanStore.listByDataSourceId": ({ scanStore }) => scanStore.listByDataSourceId(id),
  "ScanStore.listWithDetailsByDataSourceId": ({ scanStore }) => scanStore.listWithDetailsByDataSourceId(id),
  "ScanStore.listInFlightFullScans": ({ scanStore }) => scanStore.listInFlightFullScans([id]),
  "FindingStore.countByProjectId": ({ findingStore }) => findingStore.countByProjectId({ projectId: id }),
  "FindingStore.searchByProjectId": ({ findingStore }) =>
    findingStore.searchByProjectId({
      projectId: id,
      filter: { ...page, orderBy: SecretScanningFindingOrderBy.CreatedAt }
    }),
  "FindingStore.findByIdWithDetails": ({ findingStore }) => findingStore.findByIdWithDetails(id),
  "FindingStore.listLocations": ({ findingStore }) =>
    findingStore.listLocations({ findingId: id, offset: 0, limit: 1 }),
  "FindingStore.listResourcesOfFindings": ({ findingStore }) => findingStore.listResourcesOfFindings([id]),
  "ScanConfigStore.findByProjectId": ({ scanConfigStore }) => scanConfigStore.findByProjectId(id)
};

describe("Secret Scanning store reads", () => {
  const h = setupIntegration();

  const setupReplica = () => {
    const replica = vi.fn(() => h.db);
    return { replica, stores: buildStores(poolStoreConnection(h.db, replica)) };
  };

  test.each(Object.entries(PRIMARY_READS))("should read %s from the primary", async (_name, read) => {
    // Setup
    const { replica, stores } = setupReplica();

    // Action
    await read(stores);

    // Assert
    expect(replica).not.toHaveBeenCalled();
  });

  test.each(Object.entries(REPLICA_READS))("should read %s from a replica by default", async (_name, read) => {
    // Setup
    const { replica, stores } = setupReplica();

    // Action
    await read(stores);

    // Assert
    expect(replica).toHaveBeenCalled();
  });
});
