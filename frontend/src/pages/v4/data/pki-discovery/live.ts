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
import { useWatchPkiDiscoveryScans } from "@app/hooks/api/pkiDiscovery/scan-state";
import { useGetOrgSubscription } from "@app/hooks/api/subscriptions/queries";

import type { PkiDiscoveryAdapter } from "./contract";

export const pkiDiscoveryLive: PkiDiscoveryAdapter = {
  useSubscription: (orgId) => useGetOrgSubscription({ orgID: orgId }),
  useDiscoveries: useListPkiDiscoveries,
  useDiscovery: (discoveryId) => useGetPkiDiscovery({ discoveryId }),
  useLoadDiscovery: useLoadPkiDiscovery,
  useScanHistory: useGetScanHistory,
  useWatchScans: useWatchPkiDiscoveryScans,
  useInstallations: useListPkiInstallations,
  useInstallation: useGetPkiInstallation,
  useHostConnections: useListAvailableAppConnectionsForApps,
  useCreateDiscovery: useCreatePkiDiscovery,
  useUpdateDiscovery: useUpdatePkiDiscovery,
  useDeleteDiscovery: useDeletePkiDiscovery,
  useTriggerScan: useTriggerPkiDiscoveryScan,
  useUpdateInstallation: useUpdatePkiInstallation,
  useDeleteInstallation: useDeletePkiInstallation
};
