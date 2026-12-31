import { Scan, TScanRecord, TScanTransition } from "../models/scan";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../models/secret-scanning-enums";
import { TAlertScan, TPlacedScan, TScanDetails, TScanStore } from "../services/dependencies";
import { assertUuids, definedChanges, InMemorySecretScanningState } from "./in-memory-secret-scanning-state";
import { TInMemoryStoreAccess } from "./in-memory-store-access";

export class InMemoryScanStore implements TScanStore {
  constructor(
    private readonly state: InMemorySecretScanningState,
    private readonly access: TInMemoryStoreAccess
  ) {}

  async findById(id: string): Promise<Scan | null> {
    assertUuids(id);
    const row = this.state.scans.get(id);
    return row ? Scan.restore(row) : null;
  }

  async listByDataSourceId(dataSourceId: string): Promise<Scan[]> {
    return this.inDataSource(dataSourceId).map((row) => Scan.restore(row));
  }

  async listWithDetailsByDataSourceId(dataSourceId: string): Promise<(TScanRecord & TScanDetails)[]> {
    return this.inDataSource(dataSourceId).map((scan) => {
      const findingIds = new Set(
        [...this.state.locations.values()].filter(({ scanId }) => scanId === scan.id).map(({ findingId }) => findingId)
      );
      const unresolvedFindings = [...findingIds].filter(
        (id) => this.state.findings.get(id)!.status === SecretScanningFindingStatus.Unresolved
      ).length;
      return {
        ...scan,
        resourceName: this.state.resources.get(scan.resourceId)!.name,
        unresolvedFindings,
        resolvedFindings: findingIds.size - unresolvedFindings
      };
    });
  }

  async listInFlightFullScans(resourceIds: string[]): Promise<Scan[]> {
    assertUuids(...resourceIds);
    return [...this.state.scans.values()]
      .filter(
        ({ type, resourceId, status }) =>
          type === SecretScanningScanType.Historical &&
          resourceIds.includes(resourceId) &&
          Scan.IN_FLIGHT_STATUSES.includes(status)
      )
      .map((row) => Scan.restore(row));
  }

  async listStuck({ before, limit }: { before: Date; limit: number }): Promise<TPlacedScan[]> {
    return this.oldestPlaced(
      ({ status, type, progressUpdatedAt, startedAt, createdAt }) =>
        (status === SecretScanningScanStatus.Scanning ||
          (status === SecretScanningScanStatus.Queued && type === SecretScanningScanType.Realtime)) &&
        (progressUpdatedAt ?? startedAt ?? createdAt) < before,
      limit
    );
  }

  async listFullScansQueuedBefore({ before, limit }: { before: Date; limit: number }): Promise<TPlacedScan[]> {
    return this.oldestPlaced(
      ({ status, type, createdAt }) =>
        status === SecretScanningScanStatus.Queued && type === SecretScanningScanType.Historical && createdAt < before,
      limit
    );
  }

  async listForAlert({
    projectId,
    dataSourceId,
    scanIds,
    scanTriggers
  }: {
    projectId: string;
    dataSourceId: string;
    scanIds: string[];
    scanTriggers?: SecretScanningScanTrigger[];
  }): Promise<TAlertScan[]> {
    if (!scanIds.length) return [];
    assertUuids(dataSourceId, ...scanIds);
    const dataSource = this.state.dataSources.get(dataSourceId);
    if (dataSource?.projectId !== projectId) return [];

    return this.inDataSource(dataSourceId)
      .filter(({ id }) => scanIds.includes(id))
      .filter(({ trigger }) => !scanTriggers || (trigger !== null && scanTriggers.includes(trigger)))
      .map(({ id, type, trigger, resourceId }) => ({
        scanId: id,
        scanType: type,
        scanTrigger: trigger,
        resourceName: this.state.resources.get(resourceId)!.name,
        dataSourceId,
        dataSourceName: dataSource.name,
        dataSourceType: dataSource.type
      }));
  }

  async insertMany(scans: Scan[]): Promise<Scan[]> {
    this.access.assertCanWrite();
    const databaseDefaults = {
      statusMessage: null,
      createdAt: new Date(),
      startedAt: null,
      lastScannedCommit: null,
      progressUpdatedAt: null,
      lastScannedCommitDigest: null,
      completedAt: null
    };
    const rows = scans.map((scan) => ({ ...scan.toJSON(), ...databaseDefaults }));
    this.state.insertScans(rows);
    return rows.map((row) => Scan.restore(row));
  }

  async transition(scanId: string, { fromStatuses, set }: TScanTransition): Promise<boolean> {
    this.access.assertCanWrite();
    assertUuids(scanId);
    const changes = definedChanges(set);
    const row = this.state.scans.get(scanId);
    if (!row || !fromStatuses.includes(row.status)) return false;
    this.state.scans.set(scanId, { ...row, ...changes });
    return true;
  }

  private inDataSource(dataSourceId: string): TScanRecord[] {
    assertUuids(dataSourceId);
    const resourceIds = this.state.resourceIdsIn(dataSourceId);
    return [...this.state.scans.values()].filter(({ resourceId }) => resourceIds.includes(resourceId));
  }

  private oldestPlaced(matches: (scan: TScanRecord) => boolean, limit: number): TPlacedScan[] {
    return [...this.state.scans.values()]
      .filter(matches)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((row) => {
        const { name, dataSourceId } = this.state.resources.get(row.resourceId)!;
        return { scan: Scan.restore(row), resourceName: name, dataSourceId };
      });
  }
}
