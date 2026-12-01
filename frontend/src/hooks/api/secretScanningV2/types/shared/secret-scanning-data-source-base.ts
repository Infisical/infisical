import { AppConnection } from "@app/hooks/api/appConnections/enums";

// The settings every data source type shares; a type with settings of its own adds to them.
export type TSecretScanningDataSourceSettings = {
  isScanMergeCommitsEnabled: boolean;
};

export type TSecretScanningDataSourceBase = {
  id: string;
  name: string;
  description?: string | null;
  connectionId?: string | null;
  createdAt: string;
  updatedAt: string;
  projectId: string;
  connection?: {
    app: AppConnection;
    id: string;
    name: string;
  } | null;
  isAutoScanEnabled: boolean;
  isHistoricalScanEnabled: boolean;
  isScanNewCommitsEnabled: boolean;
  isDiscoveryEnabled: boolean;
  settings: TSecretScanningDataSourceSettings;
  isDisconnected: boolean;
};
