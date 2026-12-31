import type { TResourceRecord } from "../../models/resource";
import type { TProviderResource } from "../../models/scanned-resource";
import type { TResourceDetails, TResourceFilter } from "../dependencies";
import type { TDataSourceRef } from "../helpers/data-source-access";

export type TAvailableResource = TProviderResource & { isIncluded: boolean };

export type TAddedResources = { resources: TResourceRecord[]; projectId: string; dataSourceName: string };

export type TResourcesService = {
  listResources(input: TDataSourceRef): Promise<{ resources: TResourceRecord[]; projectId: string }>;
  listResourcesWithDetails(
    input: TDataSourceRef & { filter: TResourceFilter }
  ): Promise<{ resources: (TResourceRecord & TResourceDetails)[]; totalCount: number; projectId: string }>;
  // Everything the data source's connection can see, by name, so a user can pick resources to add.
  listAvailableResources(input: TDataSourceRef): Promise<{ resources: TAvailableResource[]; projectId: string }>;
  // Both return only the resources the data source didn't have, and queue a full scan of them when it scans new
  // resources' history. That scan failing to queue is only logged.
  addResource(input: TDataSourceRef & { resourceName: string }): Promise<TAddedResources>;
  addAllResources(input: TDataSourceRef): Promise<TAddedResources>;
  // Not gated on the plan: a downgraded org must still be able to remove what it added.
  removeResource(
    input: TDataSourceRef & { resourceId: string }
  ): Promise<{ resource: TResourceRecord; projectId: string; dataSourceName: string }>;
};
