import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import type { DataSource } from "../../models/data-source";
import { Resource } from "../../models/resource";
import { Scan } from "../../models/scan";
import { SCAN_NOT_STARTED_STATUS_MESSAGE } from "../../models/scan-status-messages";
import { getScannedResource, type TProviderResource } from "../../models/scanned-resource";
import { SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type { TRealtimeScanPayload } from "../../models/secret-scanning-types";
import type {
  TResourceStore,
  TScanProviderClients,
  TScanStore,
  TSecretScanningStores,
  TSecretScanningTransactionRunner
} from "../dependencies";
import type { TScanOutcome } from "./scan-outcome";
import type { TScanQueue } from "./scan-queue";
import type { TRealtimeScanJob } from "./scan-queue-types";

export type TScheduleFullScansInput = { dataSourceId: string; triggeredByUserId?: string } & (
  | {
      trigger: SecretScanningScanTrigger.Manual;
      // Leave out for every resource of the data source.
      resourceExternalId?: string;
    }
  | { trigger: SecretScanningScanTrigger.ResourcesAdded; addedExternalIds: string[] }
);

// Saves scans, then submits their jobs once the save commits, or a worker could pick a job up before its scan exists and
// drop it as deleted. A full scan whose submission fails stays queued for the stuck scan reaper to send again; nothing
// sends a realtime scan again.
export type TScanScheduler = {
  // Reads only the database, since it runs in the request: each scan's job asks the provider about its own resource.
  // A resource with a full scan in flight is left out. Throws RuleViolationError when there is no resource to scan, and
  // ExternalSystemError ("Failed to queue scan: ...") when the scans can't be saved.
  scheduleFullScans(input: TScheduleFullScansInput): Promise<void>;
  // Adds a resource a webhook told us about, and scans its history when the data source scans new resources' history.
  // That scan failing to save is only logged, and returns undefined.
  addDiscoveredResource(input: {
    dataSource: DataSource;
    resource: TProviderResource;
    trigger: SecretScanningScanTrigger.Push | SecretScanningScanTrigger.PullRequest;
  }): Promise<Resource | undefined>;
  // Never throws. Only `isDiscovered` may create the resource: a known one that is gone was removed after the push was
  // read, and its push is ignored.
  schedulePushScan(input: {
    dataSource: DataSource;
    payload: TRealtimeScanPayload;
    isDiscovered: boolean;
  }): Promise<void>;
  // Never throws. For a scan reported back to where it was requested: if it can't be saved or submitted, it is failed and
  // its report closed here, rather than left queued.
  scheduleReportedScan(input: { dataSource: DataSource; scan: Scan; payload: TRealtimeScanPayload }): Promise<void>;
};

const findKnownResource = async (
  { resourceStore }: Pick<TSecretScanningStores, "resourceStore">,
  dataSourceId: string,
  { externalId, name }: TProviderResource
): Promise<Resource | null> => {
  const resource = await resourceStore.findInDataSource({ dataSourceId, externalId });
  if (!resource || resource.name === name) return resource;

  return (await resourceStore.saveName(resource.rename(name))) ?? resource;
};

export class ScanScheduler implements TScanScheduler {
  constructor(
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly resourceStore: Pick<TResourceStore, "upsertMany">,
    private readonly scanStore: Pick<TScanStore, "insertMany">,
    private readonly scanQueue: Pick<TScanQueue, "enqueueFullScan" | "enqueueRealtimeScan">,
    private readonly scanOutcome: Pick<TScanOutcome, "failScan">,
    private readonly providerClients: TScanProviderClients
  ) {}

  async scheduleFullScans(input: TScheduleFullScansInput): Promise<void> {
    const { dataSourceId } = input;

    let scans: Scan[];
    try {
      scans = await this.saveFullScans(input);
    } catch (error) {
      logger.error(error, `Failed to queue full-scan for data source with ID "${dataSourceId}"`);

      if (error instanceof RuleViolationError) throw error;

      throw new ExternalSystemError({ message: `Failed to queue scan: ${(error as Error).message}`, cause: error });
    }

    for (const { id: scanId, resourceId } of scans) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.scanQueue.enqueueFullScan({ scanId, resourceId, dataSourceId });
      } catch (error) {
        logger.error(
          error,
          `secretScanningV2Queue: Failed to submit full scan, leaving it for redelivery [scanId=${scanId}] [resourceId=${resourceId}] [dataSourceId=${dataSourceId}]`
        );
      }
    }
  }

  async addDiscoveredResource({
    dataSource,
    resource: discovered,
    trigger
  }: {
    dataSource: DataSource;
    resource: TProviderResource;
    trigger: SecretScanningScanTrigger.Push | SecretScanningScanTrigger.PullRequest;
  }): Promise<Resource | undefined> {
    const dataSourceId = dataSource.id;
    const newResource = Resource.create({ ...discovered, dataSourceId });

    if (!dataSource.isHistoricalScanEnabled) {
      const [resource] = await this.resourceStore.upsertMany([newResource]);
      return resource;
    }

    const logDetails = `[dataSourceId=${dataSourceId}] [resourceExternalId=${discovered.externalId}]`;

    let saved: { resource: Resource; scan: Scan };
    try {
      saved = await this.transactionRunner.run(async ({ stores }) => {
        const [resource] = await stores.resourceStore.upsertMany([newResource]);
        const [scan] = await stores.scanStore.insertMany([Scan.createFull({ resourceId: resource.id, trigger })]);
        return { resource, scan };
      });
    } catch (error) {
      logger.error(error, `secretScanningV2Queue: Failed to queue full scan for discovered resource ${logDetails}`);
      return undefined;
    }

    const { resource, scan } = saved;
    try {
      await this.scanQueue.enqueueFullScan({ scanId: scan.id, resourceId: resource.id, dataSourceId });
    } catch (error) {
      logger.error(
        error,
        `secretScanningV2Queue: Failed to submit full scan for discovered resource, leaving it for redelivery [scanId=${scan.id}] ${logDetails}`
      );
    }

    return resource;
  }

  async schedulePushScan({
    dataSource,
    payload,
    isDiscovered
  }: {
    dataSource: DataSource;
    payload: TRealtimeScanPayload;
    isDiscovered: boolean;
  }): Promise<void> {
    const dataSourceId = dataSource.id;
    const pushed = getScannedResource(dataSource.type, payload);
    const logDetails = `[dataSourceId=${dataSourceId}] [resourceExternalId=${pushed.externalId}]`;

    try {
      const scan = await this.transactionRunner.run(async ({ stores }) => {
        const [resource] = isDiscovered
          ? await stores.resourceStore.upsertMany([Resource.create({ ...pushed, dataSourceId })])
          : [await findKnownResource(stores, dataSourceId, pushed)];
        if (!resource) return null;

        const [created] = await stores.scanStore.insertMany([Scan.createForPush({ resourceId: resource.id })]);
        return created;
      });

      if (!scan) {
        logger.info(`secretScanningV2Queue: skipping diff scan, resource was removed ${logDetails}`);
        return;
      }

      await this.enqueueRealtimeScan({ dataSource, scan, payload });
    } catch (error) {
      logger.error(error, `secretScanningV2Queue: Failed to queue diff scan ${logDetails}`);
    }
  }

  async scheduleReportedScan({
    dataSource,
    scan,
    payload
  }: {
    dataSource: DataSource;
    scan: Scan;
    payload: TRealtimeScanPayload;
  }): Promise<void> {
    const logDetails = `[dataSourceId=${dataSource.id}] [scanId=${scan.id}] [resourceId=${scan.resourceId}] [trigger=${scan.trigger}]`;

    try {
      await this.scanStore.insertMany([scan]);
      await this.enqueueRealtimeScan({ dataSource, scan, payload });
    } catch (error) {
      logger.error(error, `secretScanningV2Queue: Failed to queue reported realtime scan ${logDetails}`);

      try {
        await this.scanOutcome.failScan({ scanId: scan.id, statusMessage: SCAN_NOT_STARTED_STATUS_MESSAGE });
      } catch (markError) {
        logger.error(markError, `secretScanningV2Queue: Failed to mark reported realtime scan as failed ${logDetails}`);
      }

      await this.providerClients[dataSource.type]
        .getRealtimeScanReport?.(payload)
        ?.fail({ reason: SCAN_NOT_STARTED_STATUS_MESSAGE });
    }
  }

  private saveFullScans(input: TScheduleFullScansInput): Promise<Scan[]> {
    const { dataSourceId, trigger, triggeredByUserId } = input;
    const isManual = input.trigger === SecretScanningScanTrigger.Manual;
    const externalId = isManual ? input.resourceExternalId : undefined;
    const addedExternalIds = isManual ? undefined : new Set(input.addedExternalIds);

    return this.transactionRunner.run(async ({ stores }) => {
      const lockedResources = await stores.resourceStore.listByDataSourceIdForUpdate({ dataSourceId, externalId });
      const resources = addedExternalIds
        ? lockedResources.filter((resource) => addedExternalIds.has(resource.externalId))
        : lockedResources;
      Resource.assertAnyToScan(resources, { externalId });

      const inFlightScans = await stores.scanStore.listInFlightFullScans(resources.map(({ id }) => id));
      const resourcesToScan = Scan.selectResourcesToScan(resources, inFlightScans);

      return stores.scanStore.insertMany(
        resourcesToScan.map(({ id }) => Scan.createFull({ resourceId: id, trigger, triggeredByUserId }))
      );
    });
  }

  private enqueueRealtimeScan({
    dataSource,
    scan,
    payload
  }: {
    dataSource: DataSource;
    scan: Scan;
    payload: TRealtimeScanPayload;
  }): Promise<void> {
    return this.scanQueue.enqueueRealtimeScan({
      payload,
      dataSourceId: dataSource.id,
      dataSourceType: dataSource.type,
      scanId: scan.id,
      resourceId: scan.resourceId
    } as TRealtimeScanJob);
  }
}
