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
  TPkiRescanNoResultReason,
  TUpdatePkiInstallationDTO
} from "@app/hooks/api/pkiDiscovery/types";
import type { SubscriptionPlan } from "@app/hooks/api/subscriptions/types";

import type { V4Mutation, V4QueryResult, V4RefetchableQuery } from "../contract";

export type THostConnection = TAvailableAppConnection & { app: AppConnection };

/** Every mutation here announces its own success, as main's hooks do. */
export type PkiDiscoveryAdapter = {
  useSubscription: (orgId: string) => V4QueryResult<SubscriptionPlan>;
  useDiscoveries: (dto: TListPkiDiscoveriesDTO) => V4RefetchableQuery<TListPkiDiscoveriesResponse>;
  useDiscovery: (discoveryId: string, projectId: string) => V4RefetchableQuery<TPkiDiscovery>;
  /** Reads a job's latest saved version once; rejects when it can't be loaded. */
  useLoadDiscovery: () => (discoveryId: string) => Promise<TPkiDiscovery>;
  useScanHistory: (dto: TGetScanHistoryDTO) => V4RefetchableQuery<TGetScanHistoryResponse>;
  /**
   * Reads the shown jobs, their scan runs and their installations again when a scan starts or finishes. The only thing
   * here that polls for scans: reading a job writes an audit event, so useDiscoveries and useDiscovery must not.
   */
  useWatchScans: (projectId: string, shown: TPkiDiscovery[]) => void;
  useInstallations: (
    dto: TListPkiInstallationsDTO
  ) => V4RefetchableQuery<TListPkiInstallationsResponse>;
  useInstallation: (dto: { installationId: string }) => V4RefetchableQuery<TPkiInstallation>;
  /**
   * Returns a function that takes a password save's response, and reads the installation and the lists again when the
   * rescan the save started is done. onNoResult runs when that rescan saved no result or takes over two minutes.
   */
  useWatchRescan: (
    projectId: string,
    onNoResult: (installation: TPkiInstallation, reason: TPkiRescanNoResultReason) => void
  ) => (saved: TPkiInstallation) => void;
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
