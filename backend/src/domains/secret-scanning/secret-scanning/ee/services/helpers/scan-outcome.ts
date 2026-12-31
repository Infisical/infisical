import type { TTransaction } from "@app/domains/lib/transactions";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";

import { Scan, type TScanFailure } from "../../models/scan";
import {
  coveredFingerprintsLeft,
  type TFindingLocationRow,
  type TReopenedFinding,
  type TScannedLocation
} from "../../models/scan-match";
import { SecretScanningScanType } from "../../models/secret-scanning-enums";
import type { TCoveredCommits } from "../../models/secret-scanning-types";
import type { TScanCounts, TSecretScanningStores, TSecretScanningTransactionRunner } from "../dependencies";
import { toScanFailedEvent, toSecretsDetectedEvent, type TScanAlertScope } from "./scan-events";

export type TScanDataSource = { id: string; projectId: string };

export type TCompleteRealtimeScanInput = {
  dataSource: TScanDataSource;
  resourceId: string;
  scanId: string;
  rows: TFindingLocationRow[];
  // The locations the earlier scan matched in these commits count as matched by this one. Other locations saved there,
  // such as of a value since allowlisted, don't.
  covered?: TCoveredCommits;
  // Saved on the completed scan.
  getMetadata?: (scannedLocations: TScannedLocation[]) => unknown;
};

/**
 * Closing a scan. Each outcome is one transaction that moves the scan to its final status and emits its alert, so an
 * alert goes out exactly when its scan closes. A scan something else already closed (the stuck scan reaper, another
 * attempt) keeps that outcome and emits nothing.
 *
 * The alert's org is read before the transaction. A project being deleted is hidden before its scans are removed, so its
 * scans still close, with no alert.
 */
export type TScanOutcome = {
  // Null when the scan was already closed. The counts are read back, since a resumed scan never saw the batches an
  // earlier attempt saved.
  completeFullScan(input: { dataSource: TScanDataSource; scanId: string }): Promise<TScanCounts | null>;
  // Saves the findings in the transaction that closes the scan. They are saved even when it was already closed, since
  // they are real; the counts are null then.
  completeRealtimeScan(input: TCompleteRealtimeScanInput): Promise<{
    scannedLocations: TScannedLocation[];
    reopenedFindings: TReopenedFinding[];
    counts: TScanCounts | null;
  }>;
  // False when the scan was already closed. Only a failure with an `alertDataSource` alerts: leave it out when the scan
  // never really ran for the customer (a duplicate of a scan in progress, a resource the provider no longer lists, a job
  // that couldn't be queued or prepared).
  failScan(input: TScanFailure & { scanId: string; alertDataSource?: TScanDataSource }): Promise<boolean>;
};

const listCoveredLocations = async (
  { findingStore }: Pick<TSecretScanningStores, "findingStore">,
  {
    resourceId,
    covered,
    scannedLocations
  }: { resourceId: string; covered?: TCoveredCommits; scannedLocations: TScannedLocation[] }
): Promise<TScannedLocation[]> => {
  const fingerprints = coveredFingerprintsLeft(covered?.fingerprints ?? [], scannedLocations);
  return fingerprints.length ? findingStore.listScannedLocations({ resourceId, fingerprints }) : [];
};

export class ScanOutcome implements TScanOutcome {
  constructor(
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly eventEmitterService: Pick<TEventEmitterService, "within">
  ) {}

  async completeFullScan({
    dataSource,
    scanId
  }: {
    dataSource: TScanDataSource;
    scanId: string;
  }): Promise<TScanCounts | null> {
    const alertScope = await this.findAlertScope(dataSource, scanId);

    return this.transactionRunner.run(async ({ stores, tx }) => {
      if (!(await stores.scanStore.transition(scanId, Scan.complete()))) return null;

      const counts = await stores.findingStore.countByScanId(scanId);
      const newUnresolvedFindings = await stores.findingStore.countNewUnresolvedByScanId(scanId);
      await this.alertOnFindings(
        tx,
        alertScope,
        Scan.countFindingsToAlertOn({
          type: SecretScanningScanType.Historical,
          newUnresolvedFindings,
          reopenedFindings: 0
        })
      );

      return counts;
    });
  }

  async completeRealtimeScan({
    dataSource,
    resourceId,
    scanId,
    rows,
    covered,
    getMetadata
  }: TCompleteRealtimeScanInput): Promise<{
    scannedLocations: TScannedLocation[];
    reopenedFindings: TReopenedFinding[];
    counts: TScanCounts | null;
  }> {
    const alertScope = await this.findAlertScope(dataSource, scanId);

    return this.transactionRunner.run(async ({ stores, tx }) => {
      const persisted = rows.length
        ? await stores.findingStore.persistLocations({ projectId: dataSource.projectId, resourceId, scanId, rows })
        : { scannedLocations: [], reopenedFindings: [] };
      const { reopenedFindings } = persisted;
      const scannedLocations = [
        ...persisted.scannedLocations,
        ...(await listCoveredLocations(stores, { resourceId, covered, scannedLocations: persisted.scannedLocations }))
      ];

      const isCompleted = await stores.scanStore.transition(
        scanId,
        Scan.complete({ metadata: getMetadata?.(scannedLocations) })
      );
      if (!isCompleted) return { scannedLocations, reopenedFindings, counts: null };

      const counts = await stores.findingStore.countByScanId(scanId);
      const newUnresolvedFindings = await stores.findingStore.countNewUnresolvedByScanId(scanId);
      await this.alertOnFindings(
        tx,
        alertScope,
        Scan.countFindingsToAlertOn({
          type: SecretScanningScanType.Realtime,
          newUnresolvedFindings,
          reopenedFindings: reopenedFindings.length
        })
      );

      return { scannedLocations, reopenedFindings, counts };
    });
  }

  async failScan({
    scanId,
    alertDataSource,
    ...failure
  }: TScanFailure & { scanId: string; alertDataSource?: TScanDataSource }): Promise<boolean> {
    const alertScope = alertDataSource && (await this.findAlertScope(alertDataSource, scanId));

    return this.transactionRunner.run(async ({ stores, tx }) => {
      const isFailed = await stores.scanStore.transition(scanId, Scan.fail(failure));

      if (isFailed && alertScope) {
        await this.eventEmitterService
          .within(tx)
          .emit([toScanFailedEvent({ ...alertScope, errorMessage: failure.statusMessage })]);
      }

      return isFailed;
    });
  }

  private async findAlertScope(dataSource: TScanDataSource, scanId: string): Promise<TScanAlertScope | undefined> {
    const project = await this.projectsService.findProject(dataSource.projectId);
    if (!project) return undefined;

    return { orgId: project.orgId, projectId: dataSource.projectId, dataSourceId: dataSource.id, scanId };
  }

  private async alertOnFindings(tx: TTransaction, alertScope: TScanAlertScope | undefined, unresolvedFindings: number) {
    if (!alertScope || !unresolvedFindings) return;

    await this.eventEmitterService.within(tx).emit([toSecretsDetectedEvent({ ...alertScope, unresolvedFindings })]);
  }
}
