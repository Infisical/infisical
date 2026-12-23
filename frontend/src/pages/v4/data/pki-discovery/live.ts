import { useListAvailableAppConnectionsForApps } from "@app/hooks/api/appConnections/queries";
import {
  useCreatePkiDiscovery,
  useDeletePkiDiscovery,
  useDeletePkiInstallation,
  useTriggerPkiDiscoveryScan,
  useUpdatePkiDiscovery,
  useUpdatePkiInstallation
} from "@app/hooks/api/pkiDiscovery/mutations";
import {
  useGetPkiDiscovery,
  useGetPkiInstallation,
  useGetScanHistory,
  useListPkiDiscoveries,
  useListPkiInstallations,
  useLoadPkiDiscovery
} from "@app/hooks/api/pkiDiscovery/queries";
import { useWatchPkiInstallationRescan } from "@app/hooks/api/pkiDiscovery/rescan";
import { useWatchPkiDiscoveryScans } from "@app/hooks/api/pkiDiscovery/scan-state";
import { useGetOrgSubscription } from "@app/hooks/api/subscriptions/queries";

import type { PkiDiscoveryAdapter } from "./contract";

export const pkiDiscoveryLive: PkiDiscoveryAdapter = {
  useSubscription: (orgId) => useGetOrgSubscription({ orgID: orgId }),
  useDiscoveries: useListPkiDiscoveries,
  useDiscovery: (discoveryId, projectId) => useGetPkiDiscovery({ discoveryId, projectId }),
  useLoadDiscovery: useLoadPkiDiscovery,
  useScanHistory: useGetScanHistory,
  useWatchScans: useWatchPkiDiscoveryScans,
  useInstallations: useListPkiInstallations,
  useInstallation: useGetPkiInstallation,
  useWatchRescan: useWatchPkiInstallationRescan,
  useHostConnections: useListAvailableAppConnectionsForApps,
  useCreateDiscovery: useCreatePkiDiscovery,
  useUpdateDiscovery: useUpdatePkiDiscovery,
  useDeleteDiscovery: useDeletePkiDiscovery,
  useTriggerScan: useTriggerPkiDiscoveryScan,
  useUpdateInstallation: useUpdatePkiInstallation,
  useDeleteInstallation: useDeletePkiInstallation
};
