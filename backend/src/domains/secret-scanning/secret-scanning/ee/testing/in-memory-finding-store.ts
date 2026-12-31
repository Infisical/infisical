import { randomUUID } from "node:crypto";

import { OrderByDirection } from "@app/lib/types";

import { Finding, TFindingRecord, TFindingTriageChanges } from "../models/finding";
import {
  assignUnindexedFindings,
  blindIndexByUnindexedFindingId,
  firstRowByValue,
  mergeFindings,
  oldestFindingByBlindIndex,
  selectNewLocationRows,
  TFindingMerge,
  TFindingState,
  toScannedLocations,
  valueKeyOf
} from "../models/finding-merge";
import { TFindingLocationRow, TReopenedFinding, TScannedLocation } from "../models/scan-match";
import {
  SecretScanningFindingOrderBy,
  SecretScanningFindingStatus,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import {
  TFindingFilter,
  TFindingLocation,
  TFindingResource,
  TFindingScope,
  TFindingStore,
  TFindingWithDetails,
  TScanCounts
} from "../services/dependencies";
import { assertUuids, definedChanges, InMemorySecretScanningState } from "./in-memory-secret-scanning-state";
import { TInMemoryStoreAccess } from "./in-memory-store-access";

const compare = <T extends string | number | Date>(a: T, b: T) => Number(a > b) - Number(a < b);
const compareIds = (a: { id: string }, b: { id: string }) => compare(a.id, b.id);

const sortKeyOf = (finding: TFindingWithDetails, orderBy: SecretScanningFindingOrderBy): string | number | null => {
  switch (orderBy) {
    case SecretScanningFindingOrderBy.Rule:
      return finding.rule;
    case SecretScanningFindingOrderBy.ResourceName:
      return finding.resourceName;
    case SecretScanningFindingOrderBy.Author:
      return (finding.details as { author?: string | null } | null)?.author ?? null;
    case SecretScanningFindingOrderBy.Status:
      return Finding.STATUS_DISPLAY_ORDER.indexOf(finding.status);
    case SecretScanningFindingOrderBy.CreatedAt:
      return finding.createdAt.getTime();
    case SecretScanningFindingOrderBy.LocationCount:
      return finding.locationCount;
    case SecretScanningFindingOrderBy.LastDetectedAt:
    default:
      return finding.lastDetectedAt.getTime();
  }
};

// Null sorts as the largest value, as in Postgres.
const compareSortKeys = (a: string | number | null, b: string | number | null) =>
  a === null || b === null ? Number(a === null) - Number(b === null) : compare(a, b);

export class InMemoryFindingStore implements TFindingStore {
  constructor(
    private readonly state: InMemorySecretScanningState,
    private readonly access: TInMemoryStoreAccess
  ) {}

  async persistLocations({
    projectId,
    resourceId,
    scanId,
    rows
  }: {
    projectId: string;
    resourceId: string;
    scanId: string;
    rows: TFindingLocationRow[];
  }): Promise<{ scannedLocations: TScannedLocation[]; reopenedFindings: TReopenedFinding[] }> {
    this.access.assertInTransaction("Saving finding locations");
    const findingIdByFingerprint = new Map(
      [...this.state.locations.values()]
        .filter((location) => location.resourceId === resourceId)
        .map(({ fingerprint, findingId }) => [fingerprint, findingId])
    );
    const newRows = selectNewLocationRows(rows, findingIdByFingerprint);
    const newRowByValue = firstRowByValue(newRows);
    const blindIndexByFindingId = blindIndexByUnindexedFindingId({
      rows,
      findingIdByFingerprint,
      unindexedFindingIds: new Set(
        [...findingIdByFingerprint.values()].filter((id) => !this.state.findings.get(id)!.secretFindingBlindIndex)
      )
    });
    const { findingByBlindIndex, mergedIntoById, reopenedFindings } = this.mergeUnindexed({
      scanId,
      blindIndexByFindingId,
      findingByBlindIndex: this.oldestByBlindIndex(projectId)
    });

    const now = new Date();
    const findingByValue = new Map<string, TFindingState>();
    newRowByValue.forEach((row, value) => {
      const existing = row.secretFindingBlindIndex ? findingByBlindIndex.get(row.secretFindingBlindIndex) : undefined;
      if (existing) {
        const { id, rule, status } = this.state.findings.get(existing.id)!;
        const { fromStatuses, set } = Finding.reopenByScan();
        const isReopened = fromStatuses.includes(status);
        this.update(id, { lastDetectedAt: now, ...(isReopened && set) });
        if (isReopened) reopenedFindings.push({ id, rule });
        findingByValue.set(value, { id, status });
        return;
      }
      const created = Finding.create({ ...row, resourceId, scanId }, now);
      this.state.insertFindings([created.toJSON()]);
      findingByValue.set(value, created);
    });

    this.state.insertLocations(
      newRows.map((row) => {
        const { fingerprint, rule, details } = row;
        const findingId = findingByValue.get(valueKeyOf(row))!.id;
        return { id: randomUUID(), findingId, resourceId, scanId, fingerprint, rule, details, createdAt: now };
      })
    );

    const scannedLocations = toScannedLocations({
      rows,
      findingIdByFingerprint,
      mergedIntoById,
      findingById: this.state.findings,
      findingByValue,
      reopenedFindings
    });
    return { scannedLocations, reopenedFindings };
  }

  async detachResources(scope: TFindingScope): Promise<void> {
    this.access.assertInTransaction("Detaching findings");
    this.detach(scope);
  }

  async detachResourcesBatch(scope: TFindingScope, limit: number): Promise<number> {
    this.access.assertInTransaction("Detaching findings");
    return this.detach(scope, limit);
  }

  async findByIdOrLocationIdForUpdate(id: string): Promise<Finding | null> {
    this.access.assertInTransaction("Locking a finding");
    assertUuids(id);
    const locatedFindingId = this.state.locations.get(id)?.findingId;
    const [row] = [...this.state.findings.values()]
      .filter((finding) => finding.id === id || finding.id === locatedFindingId)
      .sort(compareIds);
    return row ? Finding.restore(row) : null;
  }

  async listByIdsOrLocationIdsForUpdate({
    resourceId,
    ids
  }: {
    resourceId: string;
    ids: string[];
  }): Promise<Finding[]> {
    this.access.assertInTransaction("Locking findings");
    assertUuids(resourceId, ...ids);
    const locatedFindingIds = new Set(
      ids.flatMap((id) => {
        const location = this.state.locations.get(id);
        return location?.resourceId === resourceId ? location.findingId : [];
      })
    );
    return [...this.state.findings.values()]
      .filter(
        (finding) =>
          locatedFindingIds.has(finding.id) ||
          (ids.includes(finding.id) && this.state.resourceIdsOf(finding).has(resourceId))
      )
      .sort(compareIds)
      .map((row) => Finding.restore(row));
  }

  async saveTriage(findingIds: string[], changes: TFindingTriageChanges): Promise<void> {
    this.access.assertCanWrite();
    assertUuids(...findingIds);
    const set = definedChanges(changes);
    findingIds.filter((id) => this.state.findings.has(id)).forEach((id) => this.update(id, set));
  }

  async countByScanId(scanId: string): Promise<TScanCounts> {
    assertUuids(scanId);
    const locations = [...this.state.locations.values()].filter((location) => location.scanId === scanId);
    const findingIds = [...new Set(locations.map(({ findingId }) => findingId))];
    return {
      locations: locations.length,
      findings: findingIds.length,
      unresolvedFindings: findingIds.filter(
        (id) => this.state.findings.get(id)!.status === SecretScanningFindingStatus.Unresolved
      ).length
    };
  }

  async countNewUnresolvedByScanId(scanId: string): Promise<number> {
    assertUuids(scanId);
    const scan = this.state.scans.get(scanId);
    if (!scan) return 0;
    return [...this.state.findings.values()].filter(
      ({ createdByScanId, status, createdAt }) =>
        createdByScanId === scanId && status === SecretScanningFindingStatus.Unresolved && createdAt >= scan.createdAt
    ).length;
  }

  async countByProjectId({
    projectId,
    status
  }: {
    projectId: string;
    status?: SecretScanningFindingStatus;
  }): Promise<number> {
    return this.inProject(projectId).filter((finding) => !status || finding.status === status).length;
  }

  async searchByProjectId({
    projectId,
    filter: { orderBy, orderDirection, offset, limit, ...filters }
  }: {
    projectId: string;
    filter: TFindingFilter;
  }): Promise<{ findings: TFindingWithDetails[]; totalCount: number }> {
    assertUuids(filters.resourceId, filters.dataSourceId, filters.scanId);
    const direction = orderDirection === OrderByDirection.ASC ? 1 : -1;
    const dataSourceResourceIds = filters.dataSourceId ? this.state.resourceIdsIn(filters.dataSourceId) : [];
    const findings = this.inProject(projectId)
      .filter((finding) => {
        const resourceIds = this.state.resourceIdsOf(finding);
        return (
          (!filters.status || finding.status === filters.status) &&
          (!filters.resourceId || resourceIds.has(filters.resourceId)) &&
          (!filters.dataSourceId || dataSourceResourceIds.some((id) => resourceIds.has(id))) &&
          (!filters.scanId || this.state.locationsOf(finding.id).some(({ scanId }) => scanId === filters.scanId))
        );
      })
      .map((finding) => this.withDetails(finding, filters))
      .sort((a, b) => direction * (compareSortKeys(sortKeyOf(a, orderBy), sortKeyOf(b, orderBy)) || compareIds(a, b)));
    return { findings: findings.slice(offset, offset + limit), totalCount: findings.length };
  }

  async findByIdWithDetails(findingId: string): Promise<TFindingWithDetails | null> {
    assertUuids(findingId);
    const finding = this.state.findings.get(findingId);
    return finding ? this.withDetails(finding) : null;
  }

  async listLocations({
    findingId,
    resourceId,
    offset,
    limit
  }: {
    findingId: string;
    resourceId?: string;
    offset: number;
    limit: number;
  }): Promise<{ locations: (TFindingLocation & { resourceName: string })[]; totalCount: number }> {
    assertUuids(findingId, resourceId);
    const locations = this.state
      .locationsOf(findingId)
      .filter((location) => !resourceId || location.resourceId === resourceId)
      .sort((a, b) => compare(b.createdAt, a.createdAt) || compareIds(b, a))
      .map((location) => ({ ...location, resourceName: this.state.resources.get(location.resourceId)!.name }));
    return { locations: locations.slice(offset, offset + limit), totalCount: locations.length };
  }

  async listScannedLocations({
    resourceId,
    fingerprints
  }: {
    resourceId: string;
    fingerprints: string[];
  }): Promise<TScannedLocation[]> {
    if (!fingerprints.length) return [];
    assertUuids(resourceId);
    return [...this.state.locations.values()]
      .filter((location) => location.resourceId === resourceId && fingerprints.includes(location.fingerprint))
      .map(({ findingId, fingerprint, rule, details }) => {
        const { id, status } = this.state.findings.get(findingId)!;
        return { id, status, fingerprint, rule, details, isNew: false };
      });
  }

  async listResourcesOfFindings(findingIds: string[]): Promise<{ findingId: string; id: string; name: string }[]> {
    assertUuids(...findingIds);
    return findingIds.flatMap((findingId) =>
      [...new Set(this.state.locationsOf(findingId).map(({ resourceId }) => resourceId))].map((id) => ({
        findingId,
        id,
        name: this.state.resources.get(id)!.name
      }))
    );
  }

  private update(id: string, changes: Partial<TFindingRecord>): void {
    this.state.findings.set(id, { ...this.state.findings.get(id)!, ...changes, updatedAt: new Date() });
  }

  private inProject(projectId: string): TFindingRecord[] {
    return [...this.state.findings.values()].filter(({ resourceId }) => {
      const { dataSourceId } = this.state.resources.get(resourceId)!;
      return this.state.dataSources.get(dataSourceId)!.projectId === projectId;
    });
  }

  private oldestByBlindIndex(projectId: string): Map<string, TFindingState> {
    return oldestFindingByBlindIndex(
      this.inProject(projectId)
        .sort((a, b) => compare(a.createdAt, b.createdAt) || compareIds(a, b))
        .flatMap(({ id, status, secretFindingBlindIndex }) =>
          secretFindingBlindIndex ? [{ id, status, secretFindingBlindIndex }] : []
        )
    );
  }

  private mergeUnindexed({
    scanId,
    blindIndexByFindingId,
    findingByBlindIndex
  }: {
    scanId: string;
    blindIndexByFindingId: Map<string, string>;
    findingByBlindIndex: Map<string, TFindingState>;
  }) {
    const assignment = assignUnindexedFindings({
      blindIndexByFindingId,
      findingByBlindIndex,
      findingById: this.state.findings
    });
    assignment.indexed.forEach(({ id, blindIndex }) => this.update(id, { secretFindingBlindIndex: blindIndex }));

    const resourceNameById = new Map([...this.state.resources.values()].map(({ id, name }) => [id, name]));
    const results = [...assignment.losersByWinnerId].map(([winnerId, losers]) =>
      mergeFindings({
        winner: this.state.findings.get(winnerId)!,
        losers,
        scanId,
        hasEarlierLocations: this.state.locationsOf(winnerId).some((location) => location.scanId !== scanId),
        resourceNameById
      })
    );
    this.moveLocations(assignment.mergedIntoById);
    results.forEach(({ merge }) => this.saveMerge(merge));
    assignment.mergedIntoById.forEach((_, loserId) => this.state.findings.delete(loserId));

    return {
      findingByBlindIndex: assignment.findingByBlindIndex,
      mergedIntoById: assignment.mergedIntoById,
      reopenedFindings: results.flatMap(({ reopened }) => reopened ?? [])
    };
  }

  // The oldest location takes the merged-away finding's ID, unless a location already has it.
  private moveLocations(mergedIntoById: ReadonlyMap<string, string>): void {
    const newIdById = new Map<string, string>();
    mergedIntoById.forEach((_, loserId) => {
      if (this.state.locations.has(loserId)) return;
      const [oldest] = this.state
        .locationsOf(loserId)
        .sort((a, b) => compare(a.createdAt, b.createdAt) || compareIds(a, b));
      newIdById.set(oldest.id, loserId);
    });
    this.state.replaceLocations(
      [...this.state.locations.values()].map((location) => ({
        ...location,
        id: newIdById.get(location.id) ?? location.id,
        findingId: mergedIntoById.get(location.findingId) ?? location.findingId
      }))
    );
  }

  private saveMerge({ id, verdictId, status, triageComment, memberIds }: TFindingMerge): void {
    const verdict = this.state.findings.get(verdictId)!;
    const members = memberIds.map((memberId) => this.state.findings.get(memberId)!);
    this.update(id, {
      status,
      triageComment,
      resolvedAt: status === verdict.status ? verdict.resolvedAt : null,
      triagedAt: verdict.triagedAt,
      triagedByUserId: verdict.triagedByUserId,
      createdAt: new Date(Math.min(...members.map(({ createdAt }) => createdAt.getTime()))),
      lastDetectedAt: new Date(Math.max(...members.map(({ lastDetectedAt }) => lastDetectedAt.getTime())))
    });
  }

  private detach(scope: TFindingScope, limit = Infinity): number {
    assertUuids(...("resourceIds" in scope ? scope.resourceIds : [scope.dataSourceId]));
    const resourceIds = "resourceIds" in scope ? scope.resourceIds : this.state.resourceIdsIn(scope.dataSourceId);
    const findings = [...this.state.findings.values()]
      .filter(
        ({ id, resourceId }) =>
          resourceIds.includes(resourceId) ||
          this.state.locationsOf(id).some((location) => resourceIds.includes(location.resourceId))
      )
      .sort(compareIds)
      .slice(0, limit);

    findings.forEach((finding) => {
      const locations = this.state.locationsOf(finding.id);
      locations
        .filter(({ resourceId }) => resourceIds.includes(resourceId))
        .forEach(({ id }) => this.state.locations.delete(id));
      const isCompleted = ({ scanId }: TFindingLocation) =>
        this.state.scans.get(scanId)?.status === SecretScanningScanStatus.Completed;
      const [nextLocation] = this.state
        .locationsOf(finding.id)
        .sort(
          (a, b) =>
            Number(isCompleted(b)) - Number(isCompleted(a)) || compare(a.createdAt, b.createdAt) || compareIds(a, b)
        );

      if (!nextLocation) this.state.findings.delete(finding.id);
      else if (resourceIds.includes(finding.resourceId)) {
        const { resourceId, scanId, fingerprint, details } = nextLocation;
        this.update(finding.id, { resourceId, scanId, fingerprint, details });
      }
    });

    return findings.length;
  }

  private withDetails(
    finding: TFindingRecord,
    { resourceId, dataSourceId, scanId }: Pick<TFindingFilter, "resourceId" | "dataSourceId" | "scanId"> = {}
  ): TFindingWithDetails {
    const locations = this.state.locationsOf(finding.id);
    const firstResourceId = resourceId ?? (scanId && this.state.scans.get(scanId)?.resourceId);
    const isFirst = (resource: TFindingResource) => Number(resource.id === firstResourceId);
    const isInDataSource = (resource: TFindingResource) => Number(resource.dataSourceId === dataSourceId);
    const resources = [...this.state.resourceIdsOf(finding)]
      .map((id) => this.toFindingResource(id, locations))
      .sort(
        (a, b) =>
          isFirst(b) - isFirst(a) ||
          isInDataSource(b) - isInDataSource(a) ||
          b.locationCount - a.locationCount ||
          compare(a.name, b.name) ||
          compareIds(a, b)
      );
    const named = this.toFindingResource(finding.resourceId, locations);

    return {
      ...finding,
      projectId: this.state.dataSources.get(named.dataSourceId)!.projectId,
      dataSourceId: named.dataSourceId,
      dataSourceName: named.dataSourceName,
      dataSourceType: named.dataSourceType,
      resourceName: named.name,
      locationCount: locations.length,
      resources
    };
  }

  private toFindingResource(id: string, locations: TFindingLocation[]): TFindingResource {
    const { name, dataSourceId } = this.state.resources.get(id)!;
    const dataSource = this.state.dataSources.get(dataSourceId)!;
    return {
      id,
      name,
      dataSourceId,
      dataSourceName: dataSource.name,
      dataSourceType: dataSource.type,
      locationCount: locations.filter(({ resourceId }) => resourceId === id).length
    };
  }
}
