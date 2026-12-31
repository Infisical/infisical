import { TSnapshotState } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { DatabaseError } from "@app/lib/errors";

import { TDataSourceRecord } from "../models/data-source";
import { TFindingRecord } from "../models/finding";
import { TResourceRecord } from "../models/resource";
import { TScanRecord } from "../models/scan";
import { TScanConfigRecord } from "../models/scan-config";
import { TFindingLocation } from "../services/dependencies";

type TTables = {
  dataSources: Map<string, TDataSourceRecord>;
  resources: Map<string, TResourceRecord>;
  scans: Map<string, TScanRecord>;
  findings: Map<string, TFindingRecord>;
  locations: Map<string, TFindingLocation>;
  // By project ID.
  scanConfigs: Map<string, TScanConfigRecord>;
};

const byId = <T extends { id: string }>(records: T[]) => new Map(records.map((record) => [record.id, record]));

export const queryError = (message: string) =>
  new DatabaseError({ name: "InMemorySecretScanningStores", message, error: new Error(message) });

// Undefined leaves a column unchanged, as knex does. Knex also refuses an update that sets nothing, even when no row
// matches it.
export const definedChanges = <T extends object>(changes: T): Partial<T> => {
  const defined = Object.entries(changes).filter(([, value]) => value !== undefined);
  if (!defined.length) throw queryError("The update sets no column");
  return Object.fromEntries(defined) as Partial<T>;
};

const UUID_REGEX = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Postgres fails a query that compares a uuid column with anything else.
export const assertUuids = (...ids: (string | undefined)[]): void => {
  const invalid = ids.find((id) => id !== undefined && !UUID_REGEX.test(id));
  if (invalid !== undefined) throw queryError(`invalid input syntax for type uuid: "${invalid}"`);
};

const assertParents = (parents: ReadonlyMap<string, unknown>, ids: string[]): void => {
  const missing = ids.find((id) => !parents.has(id));
  if (missing !== undefined) throw queryError(`The row references "${missing}", which does not exist`);
};

// All or nothing, like one INSERT.
const insertRows = <T extends { id: string }>(table: Map<string, T>, rows: T[]): void => {
  assertUuids(...rows.map(({ id }) => id));
  const duplicate = rows.find(({ id }, index) => table.has(id) || rows.findIndex((row) => row.id === id) !== index);
  if (duplicate) throw queryError(`A row with ID "${duplicate.id}" already exists`);
  rows.forEach((row) => table.set(row.id, row));
};

// The tables the in-memory stores share, with the primary keys, foreign keys and cascades of the Postgres ones; the
// projects, connections and users they reference aren't checked. Rows are replaced, never changed in place, so a
// snapshot is a copy of the maps.
export class InMemorySecretScanningState implements TSnapshotState {
  private tables: TTables = {
    dataSources: new Map(),
    resources: new Map(),
    scans: new Map(),
    findings: new Map(),
    locations: new Map(),
    scanConfigs: new Map()
  };

  private readonly orgIdByProjectId = new Map<string, string>();

  get dataSources() {
    return this.tables.dataSources;
  }

  get resources() {
    return this.tables.resources;
  }

  get scans() {
    return this.tables.scans;
  }

  get findings() {
    return this.tables.findings;
  }

  get locations() {
    return this.tables.locations;
  }

  get scanConfigs() {
    return this.tables.scanConfigs;
  }

  seedProject({ projectId, orgId }: { projectId: string; orgId: string }): void {
    this.orgIdByProjectId.set(projectId, orgId);
  }

  orgIdOf(projectId: string): string | undefined {
    return this.orgIdByProjectId.get(projectId);
  }

  locationsOf(findingId: string): TFindingLocation[] {
    return [...this.locations.values()].filter((location) => location.findingId === findingId);
  }

  // The resources that hold the finding: its locations', or the one it names when it was saved before locations existed.
  resourceIdsOf(finding: TFindingRecord): Set<string> {
    const locations = this.locationsOf(finding.id);
    return new Set(locations.length ? locations.map(({ resourceId }) => resourceId) : [finding.resourceId]);
  }

  resourceIdsIn(dataSourceId: string): string[] {
    return [...this.resources.values()].filter((row) => row.dataSourceId === dataSourceId).map(({ id }) => id);
  }

  insertDataSource(row: TDataSourceRecord): void {
    insertRows(this.dataSources, [row]);
  }

  insertResources(rows: TResourceRecord[]): void {
    assertParents(
      this.dataSources,
      rows.map(({ dataSourceId }) => dataSourceId)
    );
    insertRows(this.resources, rows);
  }

  insertScans(rows: TScanRecord[]): void {
    assertParents(
      this.resources,
      rows.map(({ resourceId }) => resourceId)
    );
    insertRows(this.scans, rows);
  }

  insertFindings(rows: TFindingRecord[]): void {
    this.assertFoundIn(rows);
    assertParents(
      this.scans,
      rows.flatMap(({ createdByScanId }) => createdByScanId ?? [])
    );
    insertRows(this.findings, rows);
  }

  insertLocations(rows: TFindingLocation[]): void {
    this.assertFoundIn(rows);
    assertParents(
      this.findings,
      rows.map(({ findingId }) => findingId)
    );
    insertRows(this.locations, rows);
  }

  // Last saved first, so of scans saved in one millisecond the later one counts as the newest, as its microseconds make
  // it on Postgres.
  newestScans(matches: (scan: TScanRecord) => boolean): TScanRecord[] {
    return [...this.scans.values()].filter(matches).reverse();
  }

  deleteDataSource(id: string): boolean {
    const isDeleted = this.dataSources.delete(id);
    this.resourceIdsIn(id).forEach((resourceId) => this.deleteResource(resourceId));
    return isDeleted;
  }

  deleteResource(id: string): void {
    this.resources.delete(id);
    const scanIds = new Set([...this.scans.values()].filter((row) => row.resourceId === id).map((row) => row.id));
    scanIds.forEach((scanId) => this.scans.delete(scanId));
    this.locations.forEach(({ id: locationId, resourceId, scanId }) => {
      if (resourceId === id || scanIds.has(scanId)) this.locations.delete(locationId);
    });
    this.findings.forEach((finding) => {
      if (finding.resourceId === id || scanIds.has(finding.scanId)) this.deleteFinding(finding.id);
      else if (finding.createdByScanId && scanIds.has(finding.createdByScanId)) {
        this.findings.set(finding.id, { ...finding, createdByScanId: null });
      }
    });
  }

  deleteFinding(id: string): void {
    this.findings.delete(id);
    this.locationsOf(id).forEach((location) => this.locations.delete(location.id));
  }

  replaceLocations(locations: TFindingLocation[]): void {
    this.tables.locations = byId(locations);
  }

  snapshot(): unknown {
    const { dataSources, resources, scans, findings, locations, scanConfigs } = this.tables;
    return {
      dataSources: new Map(dataSources),
      resources: new Map(resources),
      scans: new Map(scans),
      findings: new Map(findings),
      locations: new Map(locations),
      scanConfigs: new Map(scanConfigs)
    } satisfies TTables;
  }

  restore(snapshot: unknown): void {
    this.tables = snapshot as TTables;
  }

  private assertFoundIn(rows: { resourceId: string; scanId: string }[]): void {
    assertParents(
      this.resources,
      rows.map(({ resourceId }) => resourceId)
    );
    assertParents(
      this.scans,
      rows.map(({ scanId }) => scanId)
    );
  }
}
