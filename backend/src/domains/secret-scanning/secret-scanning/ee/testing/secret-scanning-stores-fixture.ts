import { randomUUID } from "node:crypto";

import { TDataSourceRecord } from "../models/data-source";
import { TFindingRecord } from "../models/finding";
import { TResourceRecord } from "../models/resource";
import { TScanRecord } from "../models/scan";
import { SecretScanningDataSource } from "../models/secret-scanning-enums";
import { TFindingLocation, TSecretScanningStores } from "../services/dependencies";
import { InMemorySecretScanningState } from "./in-memory-secret-scanning-state";
import { buildInMemorySecretScanningStores } from "./in-memory-secret-scanning-stores";
import {
  buildDataSourceRecord,
  buildFindingRecord,
  buildLocationRecord,
  buildResourceRecord,
  buildScanRecord
} from "./row-fixtures";

// Writes rows as given, including the times and statuses no store method sets.
export type TRowSeeder = {
  dataSource(record: TDataSourceRecord): Promise<void>;
  resource(record: TResourceRecord): Promise<void>;
  scan(record: TScanRecord): Promise<void>;
  finding(record: TFindingRecord): Promise<void>;
  location(record: TFindingLocation): Promise<void>;
};

// Foreign keys make each backend create its own projects, connections and users.
export type TSecretScanningStoresFixture = {
  stores: TSecretScanningStores;
  newProject: () => Promise<{ projectId: string; orgId: string }>;
  newConnectionId: (orgId: string, type?: SecretScanningDataSource) => Promise<string>;
  newUserId: () => Promise<string>;
  seed: TRowSeeder;
  // Runs the work on stores bound to one transaction, as the bundle from `run` is.
  inTransaction: <T>(work: (stores: TSecretScanningStores) => Promise<T>) => Promise<T>;
};

export const inMemoryRowSeeder = (state: InMemorySecretScanningState): TRowSeeder => ({
  dataSource: async (record) => state.insertDataSource(record),
  resource: async (record) => state.insertResources([record]),
  scan: async (record) => state.insertScans([record]),
  finding: async (record) => state.insertFindings([record]),
  location: async (record) => state.insertLocations([record])
});

export const inMemorySecretScanningStoresFixture = async (): Promise<TSecretScanningStoresFixture> => {
  const { state, transactionRunner, ...stores } = buildInMemorySecretScanningStores();
  return {
    stores,
    newProject: async () => {
      const project = { projectId: randomUUID(), orgId: randomUUID() };
      state.seedProject(project);
      return project;
    },
    newConnectionId: async () => randomUUID(),
    newUserId: async () => randomUUID(),
    seed: inMemoryRowSeeder(state),
    inTransaction: (work) => transactionRunner.run(({ stores: transactionStores }) => work(transactionStores))
  };
};

// Seeds rows and the parents they need.
export const buildScenario = (fixture: TSecretScanningStoresFixture) => {
  const { seed } = fixture;

  const dataSource = async ({
    project,
    ...overrides
  }: Partial<TDataSourceRecord> & { project?: { projectId: string; orgId: string } } = {}) => {
    const { projectId, orgId } = project ?? (await fixture.newProject());
    const connectionId =
      overrides.connectionId === undefined
        ? await fixture.newConnectionId(orgId, overrides.type)
        : overrides.connectionId;
    const record = buildDataSourceRecord({ projectId, ...overrides, connectionId });
    await seed.dataSource(record);
    return record;
  };

  const resource = async (overrides: Partial<TResourceRecord> = {}) => {
    const record = buildResourceRecord({
      ...overrides,
      dataSourceId: overrides.dataSourceId ?? (await dataSource()).id
    });
    await seed.resource(record);
    return record;
  };

  const scan = async (overrides: Partial<TScanRecord> = {}) => {
    const record = buildScanRecord({ ...overrides, resourceId: overrides.resourceId ?? (await resource()).id });
    await seed.scan(record);
    return record;
  };

  // A finding with no locations, as saved before they existed.
  const finding = async (of: TScanRecord, overrides: Partial<TFindingRecord> = {}) => {
    const record = buildFindingRecord({ resourceId: of.resourceId, scanId: of.id, ...overrides });
    await seed.finding(record);
    return record;
  };

  const location = async (of: TScanRecord, findingId: string, overrides: Partial<TFindingLocation> = {}) => {
    const record = buildLocationRecord({ resourceId: of.resourceId, scanId: of.id, findingId, ...overrides });
    await seed.location(record);
    return record;
  };

  const locatedFinding = async (of: TScanRecord, overrides: Partial<TFindingRecord> = {}) => {
    const record = await finding(of, overrides);
    await location(of, record.id, { fingerprint: record.fingerprint });
    return record;
  };

  return { dataSource, resource, scan, finding, location, locatedFinding };
};
