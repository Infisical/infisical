import type { DataSource } from "../../models/data-source";
import type { Resource } from "../../models/resource";
import type { Scan } from "../../models/scan";
import type { TProviderResource } from "../../models/scanned-resource";
import type { SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type { TRealtimeScanPayload } from "../../models/secret-scanning-types";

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
