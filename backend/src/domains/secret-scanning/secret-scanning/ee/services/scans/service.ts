import type { TScanRecord } from "../../models/scan";
import type { TScanDetails } from "../dependencies";
import type { TDataSourceRef } from "../helpers/data-source-access";
import type { TDataSourceView } from "../helpers/data-source-view";

export type TScansService = {
  listScans(input: TDataSourceRef): Promise<{ scans: TScanRecord[]; projectId: string }>;
  listScansWithDetails(input: TDataSourceRef): Promise<{ scans: (TScanRecord & TScanDetails)[]; projectId: string }>;
  // Scans the history of every resource of the data source, or of one.
  triggerScan(input: TDataSourceRef & { resourceId?: string }): Promise<TDataSourceView>;
};
