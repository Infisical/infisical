import { logger } from "@app/lib/logger";

import { SecretScanningScanStatus } from "../../models/secret-scanning-enums";
import type { TDataSourceStore, TPlacedScan, TScanProviderClients, TScanStore } from "../dependencies";
import { toScanClosedAuditEvent, type TScanAuditRecorder } from "../helpers/scan-audit";
import type { TScanOutcome } from "../helpers/scan-outcome";
import { QUEUED_SCAN_REDELIVERY_GRACE_MS, STUCK_SCAN_REAP_BATCH_SIZE, type TScanQueue } from "../helpers/scan-queue";

export type TStuckScansService = {
  // Sends queued full scans whose job never reached the queue again, then fails scans that stopped making progress. A
  // worker killed mid-scan never reaches its own failure path, so its scan would stay in progress forever. One scan
  // failing to be handled is only logged.
  recoverStuckScans(): Promise<void>;
};

export type TStuckScansConfig = {
  // How long a scan may go without progress. Longer than one commit batch can take, or a healthy scan would be failed.
  stuckScanTimeoutMs: number;
};

export class StuckScansService implements TStuckScansService {
  constructor(
    private readonly dataSourceStore: Pick<TDataSourceStore, "findById">,
    private readonly scanStore: Pick<TScanStore, "listFullScansQueuedBefore" | "listStuck">,
    private readonly scanQueue: Pick<TScanQueue, "enqueueFullScan">,
    private readonly scanProviderClients: TScanProviderClients,
    private readonly scanOutcome: Pick<TScanOutcome, "failScan">,
    private readonly scanAuditRecorder: TScanAuditRecorder,
    private readonly config: TStuckScansConfig
  ) {}

  async recoverStuckScans(): Promise<void> {
    // A scan saved as queued whose job never reached the queue (Redis rejected it, or the process stopped before
    // submitting it) would otherwise wait forever, and block new scans of its resource as already in flight.
    const queuedScans = await this.scanStore.listFullScansQueuedBefore({
      before: new Date(Date.now() - QUEUED_SCAN_REDELIVERY_GRACE_MS),
      limit: STUCK_SCAN_REAP_BATCH_SIZE
    });
    for (const queuedScan of queuedScans) {
      // eslint-disable-next-line no-await-in-loop
      await this.redeliver(queuedScan);
    }

    const stuckScans = await this.scanStore.listStuck({
      before: new Date(Date.now() - this.config.stuckScanTimeoutMs),
      limit: STUCK_SCAN_REAP_BATCH_SIZE
    });
    if (!stuckScans.length) return;

    logger.warn(`secretScanningV2Queue: Reaping Stuck Scans [count=${stuckScans.length}]`);

    for (const stuckScan of stuckScans) {
      // eslint-disable-next-line no-await-in-loop
      await this.giveUp(stuckScan);
    }
  }

  private async redeliver({ scan: { id: scanId, resourceId }, dataSourceId }: TPlacedScan): Promise<void> {
    try {
      await this.scanQueue.enqueueFullScan({ scanId, resourceId, dataSourceId });
    } catch (error) {
      logger.error(
        error,
        `secretScanningV2Queue: Failed to redeliver queued full scan [scanId=${scanId}] [resourceId=${resourceId}] [dataSourceId=${dataSourceId}]`
      );
    }
  }

  private async giveUp({ scan, resourceName, dataSourceId }: TPlacedScan): Promise<void> {
    const logDetails = `[scanId=${scan.id}] [resourceId=${scan.resourceId}] [dataSourceId=${dataSourceId}] [startedAt=${scan.startedAt?.toISOString()}]`;

    try {
      const dataSource = await this.dataSourceStore.findById(dataSourceId);
      const failure = scan.giveUp();

      const isFailed = await this.scanOutcome.failScan({
        scanId: scan.id,
        ...failure,
        alertDataSource: dataSource ?? undefined
      });
      if (!isFailed) return;

      logger.warn(`secretScanningV2Queue: Reaped Stuck Scan ${logDetails}`);

      if (!dataSource) return;

      await this.scanProviderClients[dataSource.type]
        .getScanReport?.({ scan, dataSource, resourceName })
        ?.fail({ reason: failure.statusMessage, isTimedOut: true });

      await this.scanAuditRecorder.record(dataSource.projectId, [
        toScanClosedAuditEvent({
          dataSource,
          resource: { id: scan.resourceId, name: resourceName },
          scan,
          status: SecretScanningScanStatus.Failed
        })
      ]);
    } catch (error) {
      logger.error(error, `secretScanningV2Queue: Failed to Reap Stuck Scan ${logDetails}`);
    }
  }
}
