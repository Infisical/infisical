import { AppConnection } from "@app/hooks/api/appConnections/enums";

// The config keys every data source type has; each type adds its own.
export type TSecretScanningSharedConfig = {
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
  isDisconnected: boolean;
};
