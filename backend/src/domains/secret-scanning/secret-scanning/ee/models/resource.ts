import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { TProviderResource } from "./scanned-resource";

export type TResourceRecord = {
  id: string;
  externalId: string;
  name: string;
  dataSourceId: string;
  createdAt: Date;
  updatedAt: Date;
};

// A repository or project a data source scans.
export class Resource {
  private constructor(
    readonly id: string,
    readonly externalId: string,
    readonly name: string,
    readonly dataSourceId: string,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(input: TProviderResource & { dataSourceId: string }, now: Date = new Date()): Resource {
    return Resource.restore({ ...input, id: randomUUID(), createdAt: now, updatedAt: now });
  }

  static restore(record: TResourceRecord): Resource {
    return new Resource(
      record.id,
      record.externalId,
      record.name,
      record.dataSourceId,
      record.createdAt,
      record.updatedAt
    );
  }

  static notInDataSource({ resourceId, dataSourceId }: { resourceId: string; dataSourceId: string }) {
    return new EntityNotFoundError({
      message: `Could not find Secret Scanning Resource with ID "${resourceId}" for Data Source with ID "${dataSourceId}"`
    });
  }

  // The provider's resources the data source doesn't have yet. A rename keeps the external ID, so names aren't compared.
  static selectNew<T extends TProviderResource>(existing: Resource[], provided: T[]): T[] {
    const existingExternalIds = new Set(existing.map(({ externalId }) => externalId));
    return provided.filter(({ externalId }) => !existingExternalIds.has(externalId));
  }

  // Without an external ID the scan was asked for every resource of the data source.
  static assertAnyToScan(resources: Resource[], { externalId }: { externalId?: string } = {}) {
    if (resources.length) return;

    throw new RuleViolationError({
      message: externalId
        ? "This resource is no longer in the data source."
        : "This data source has no resources to scan. Add one, then try again."
    });
  }

  rename(name: string): Resource {
    return Resource.restore({ ...this.toJSON(), name });
  }

  isGitHubRepository(repositoryId: number): boolean {
    return this.externalId === String(repositoryId);
  }

  // Undefined when the instance has no site URL, or the org isn't known.
  findingsUrl({ siteUrl, orgId }: { siteUrl?: string; orgId?: string }): string | undefined {
    if (!siteUrl || !orgId) return undefined;
    return `${siteUrl}/organizations/${orgId}/secret-scanning/findings?resourceId=${this.id}`;
  }

  toJSON(): TResourceRecord {
    return {
      id: this.id,
      externalId: this.externalId,
      name: this.name,
      dataSourceId: this.dataSourceId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
