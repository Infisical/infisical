import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type {
  TCreatePkiDiscoveryDTO,
  TDeletePkiDiscoveryDTO,
  TDeletePkiInstallationDTO,
  TGetScanHistoryDTO,
  TGetScanHistoryResponse,
  TListPkiDiscoveriesDTO,
  TListPkiDiscoveriesResponse,
  TListPkiInstallationsDTO,
  TListPkiInstallationsResponse,
  TPkiDiscovery,
  TPkiInstallation,
  TTriggerPkiDiscoveryScanDTO,
  TTriggerPkiDiscoveryScanResponse,
  TUpdatePkiDiscoveryDTO,
  TUpdatePkiInstallationDTO
} from "@app/hooks/api/pkiDiscovery/types";
import type { SubscriptionPlan } from "@app/hooks/api/subscriptions/types";

import type { V4Mutation, V4QueryResult } from "../contract";

export type TPollingOptions = { refetchInterval?: number | false };

export type THostConnection = TAvailableAppConnection & { app: AppConnection };

/** A query a page can retry after a failed load, or reload to get the latest saved version. */
export type TRefetchableQuery<TData> = V4QueryResult<TData> & {
  isFetching: boolean;
  /** Resolves with the error, and the previous data, when the reload fails. */
  refetch: () => Promise<{ data?: TData; error: unknown }>;
};

/** Every mutation here announces its own success, as main's hooks do. */
export type PkiDiscoveryAdapter = {
  useSubscription: (orgId: string) => V4QueryResult<SubscriptionPlan>;
  useDiscoveries: (dto: TListPkiDiscoveriesDTO) => TRefetchableQuery<TListPkiDiscoveriesResponse>;
  useDiscovery: (discoveryId: string) => TRefetchableQuery<TPkiDiscovery>;
  useScanHistory: (
    dto: TGetScanHistoryDTO,
    options?: TPollingOptions
  ) => TRefetchableQuery<TGetScanHistoryResponse>;
  /** Refreshes scan runs and installations once a running scan finishes. */
  useRefreshAfterScan: (discoveryId: string, projectId: string, isScanRunning: boolean) => void;
  useInstallations: (
    dto: TListPkiInstallationsDTO,
    options?: TPollingOptions
  ) => TRefetchableQuery<TListPkiInstallationsResponse>;
  useInstallation: (
    dto: { installationId: string },
    options?: { refetchInterval: (installation?: TPkiInstallation) => number | false }
  ) => V4QueryResult<TPkiInstallation>;
  useHostConnections: (
    apps: AppConnection[],
    projectId: string
  ) => { connections: THostConnection[]; isPending: boolean; error: unknown };
  useCreateDiscovery: V4Mutation<TCreatePkiDiscoveryDTO, TPkiDiscovery>;
  useUpdateDiscovery: V4Mutation<TUpdatePkiDiscoveryDTO, TPkiDiscovery>;
  useDeleteDiscovery: V4Mutation<TDeletePkiDiscoveryDTO, TPkiDiscovery>;
  // Resolves undefined for a click made while an earlier one is still starting its scan.
  useTriggerScan: V4Mutation<
    TTriggerPkiDiscoveryScanDTO & { projectId: string },
    TTriggerPkiDiscoveryScanResponse | undefined
  >;
  useUpdateInstallation: V4Mutation<
    TUpdatePkiInstallationDTO & { projectId: string },
    TPkiInstallation
  >;
  useDeleteInstallation: V4Mutation<
    TDeletePkiInstallationDTO & { projectId: string },
    TPkiInstallation
  >;
};
