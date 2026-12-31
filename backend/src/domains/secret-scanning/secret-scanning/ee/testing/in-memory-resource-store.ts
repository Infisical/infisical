import { OrderByDirection } from "@app/lib/types";

import { Resource, TResourceRecord } from "../models/resource";
import { Scan } from "../models/scan";
import {
  SecretScanningFindingStatus,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { TResourceDetails, TResourceFilter, TResourceStore } from "../services/dependencies";
import { assertUuids, InMemorySecretScanningState, queryError } from "./in-memory-secret-scanning-state";
import { TInMemoryStoreAccess } from "./in-memory-store-access";

type TResourceWithDetails = TResourceRecord & TResourceDetails;

const statusRankOf = ({ lastScanStatus, unresolvedFindings }: TResourceWithDetails): number => {
  if (lastScanStatus === null) return 4;
  if (lastScanStatus === SecretScanningScanStatus.Failed) return 0;
  if (lastScanStatus === SecretScanningScanStatus.Scanning) return 2;
  if (lastScanStatus === SecretScanningScanStatus.Queued) return 3;
  return unresolvedFindings > 0 ? 1 : 5;
};

const compareIds = (a: { id: string }, b: { id: string }) => Number(a.id > b.id) - Number(a.id < b.id);

export class InMemoryResourceStore implements TResourceStore {
  constructor(
    private readonly state: InMemorySecretScanningState,
    private readonly access: TInMemoryStoreAccess
  ) {}

  async findById(id: string): Promise<Resource | null> {
    assertUuids(id);
    const row = this.state.resources.get(id);
    return row ? Resource.restore(row) : null;
  }

  async findInDataSource(
    input: { dataSourceId: string } & ({ id: string } | { externalId: string })
  ): Promise<Resource | null> {
    if ("id" in input) assertUuids(input.id);
    const resources = await this.listByDataSourceId(input.dataSourceId);
    return (
      resources.find((resource) =>
        "id" in input ? resource.id === input.id : resource.externalId === input.externalId
      ) ?? null
    );
  }

  async listByDataSourceId(dataSourceId: string): Promise<Resource[]> {
    assertUuids(dataSourceId);
    return [...this.state.resources.values()]
      .filter((row) => row.dataSourceId === dataSourceId)
      .map((row) => Resource.restore(row));
  }

  async searchWithDetails({
    dataSourceId,
    filter: { search, orderBy, orderDirection, offset, limit }
  }: {
    dataSourceId: string;
    filter: TResourceFilter;
  }): Promise<{ resources: TResourceWithDetails[]; totalCount: number }> {
    const direction = orderDirection === OrderByDirection.ASC ? 1 : -1;
    const compare = (a: TResourceWithDetails, b: TResourceWithDetails): number => {
      if (orderBy === SecretScanningResourceOrderBy.Status) {
        return (
          direction * (statusRankOf(a) - statusRankOf(b)) || direction * (b.unresolvedFindings - a.unresolvedFindings)
        );
      }
      if (orderBy === SecretScanningResourceOrderBy.LastScanned) {
        if (!a.lastScannedAt || !b.lastScannedAt) return Number(!a.lastScannedAt) - Number(!b.lastScannedAt);
        return direction * (a.lastScannedAt.getTime() - b.lastScannedAt.getTime());
      }
      return direction * a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    };

    const resources = (await this.listByDataSourceId(dataSourceId))
      .filter(({ name }) => !search || name.toLowerCase().includes(search.toLowerCase()))
      .map((resource) => ({ ...resource.toJSON(), ...this.detailsOf(resource.id) }))
      .sort((a, b) => compare(a, b) || direction * compareIds(a, b));
    return { resources: resources.slice(offset, offset + limit), totalCount: resources.length };
  }

  async listByDataSourceIdForUpdate({
    dataSourceId,
    externalId
  }: {
    dataSourceId: string;
    externalId?: string;
  }): Promise<Resource[]> {
    this.access.assertInTransaction("Locking resources");
    return (await this.listByDataSourceId(dataSourceId))
      .filter((resource) => !externalId || resource.externalId === externalId)
      .sort(compareIds);
  }

  async upsertMany(resources: Resource[]): Promise<Resource[]> {
    this.access.assertCanWrite();
    const conflictTargets = resources.map(({ dataSourceId, externalId }) => `${dataSourceId}:${externalId}`);
    if (new Set(conflictTargets).size < conflictTargets.length) {
      throw queryError("ON CONFLICT DO UPDATE command cannot affect row a second time");
    }
    const now = new Date();
    const saved = resources.map((resource) => {
      const existing = [...this.state.resources.values()].find(
        (row) => row.dataSourceId === resource.dataSourceId && row.externalId === resource.externalId
      );
      return existing
        ? { isNew: false, row: { ...existing, name: resource.name, updatedAt: now } }
        : { isNew: true, row: { ...resource.toJSON(), createdAt: now, updatedAt: now } };
    });
    this.state.insertResources(saved.filter(({ isNew }) => isNew).map(({ row }) => row));
    saved.filter(({ isNew }) => !isNew).forEach(({ row }) => this.state.resources.set(row.id, row));
    return saved.map(({ row }) => Resource.restore(row));
  }

  async saveName({ id, name }: Resource): Promise<Resource | null> {
    this.access.assertCanWrite();
    assertUuids(id);
    const row = this.state.resources.get(id);
    if (!row) return null;
    const updated = { ...row, name, updatedAt: new Date() };
    this.state.resources.set(id, updated);
    return Resource.restore(updated);
  }

  async deleteById(id: string): Promise<void> {
    this.access.assertCanWrite();
    assertUuids(id);
    this.state.deleteResource(id);
  }

  private detailsOf(resourceId: string): TResourceDetails {
    const scans = this.state.newestScans((scan) => scan.resourceId === resourceId);

    return {
      ...Scan.summarize(scans),
      unresolvedFindings: [...this.state.findings.values()].filter(
        (finding) =>
          finding.status === SecretScanningFindingStatus.Unresolved && this.state.resourceIdsOf(finding).has(resourceId)
      ).length
    };
  }
}
