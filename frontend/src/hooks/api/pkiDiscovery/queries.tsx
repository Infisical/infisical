import { useQuery, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { withManualScanTime } from "./manual-scan";
import {
  TGetLatestScanDTO,
  TGetPkiDiscoveryDTO,
  TGetPkiInstallationDTO,
  TGetScanHistoryDTO,
  TGetScanHistoryResponse,
  TListPkiDiscoveriesDTO,
  TListPkiDiscoveriesResponse,
  TListPkiInstallationsDTO,
  TListPkiInstallationsResponse,
  TPkiDiscovery,
  TPkiDiscoveryScan,
  TPkiInstallation
} from "./types";

export const pkiDiscoveryKeys = {
  all: ["pkiDiscovery"] as const,
  list: (projectId: string) => [...pkiDiscoveryKeys.all, "list", projectId] as const,
  listWithOpts: (filters: TListPkiDiscoveriesDTO) =>
    [...pkiDiscoveryKeys.list(filters.projectId), filters] as const,
  details: () => [...pkiDiscoveryKeys.all, "detail"] as const,
  discovery: (discoveryId: string) => [...pkiDiscoveryKeys.details(), discoveryId] as const,
  scanState: (projectId: string) => [...pkiDiscoveryKeys.all, "scanState", projectId] as const,
  latestScans: () => [...pkiDiscoveryKeys.all, "latestScan"] as const,
  latestScan: (discoveryId: string) => [...pkiDiscoveryKeys.latestScans(), discoveryId] as const,
  scanHistories: () => [...pkiDiscoveryKeys.all, "scanHistory"] as const,
  scanHistory: (filters: TGetScanHistoryDTO) =>
    [...pkiDiscoveryKeys.scanHistories(), filters.discoveryId, filters] as const
};

export const pkiInstallationKeys = {
  all: ["pkiInstallation"] as const,
  list: (projectId: string) => [...pkiInstallationKeys.all, "list", projectId] as const,
  listWithOpts: (filters: TListPkiInstallationsDTO) =>
    [...pkiInstallationKeys.list(filters.projectId), filters] as const,
  installation: (installationId: string) =>
    [...pkiInstallationKeys.all, "detail", installationId] as const
};

type TPollingOptions = { refetchInterval?: number | false };

export const useListPkiDiscoveries = ({
  projectId,
  offset = 0,
  limit = 25,
  search
}: TListPkiDiscoveriesDTO) => {
  return useQuery({
    queryKey: pkiDiscoveryKeys.listWithOpts({ projectId, offset, limit, search }),
    queryFn: async () => {
      const params = new URLSearchParams({
        projectId,
        offset: String(offset),
        limit: String(limit)
      });
      if (search) {
        params.append("search", search);
      }
      const { data } = await apiRequest.get<TListPkiDiscoveriesResponse>(
        `/api/v1/cert-manager/discovery-jobs?${params.toString()}`
      );
      return { ...data, discoveries: data.discoveries.map((job) => withManualScanTime(job)) };
    },
    enabled: Boolean(projectId),
    placeholderData: (previousData) => previousData
  });
};

const fetchPkiDiscovery = async (discoveryId: string) => {
  const { data } = await apiRequest.get<TPkiDiscovery>(
    `/api/v1/cert-manager/discovery-jobs/${discoveryId}`
  );
  return withManualScanTime(data);
};

export const useGetPkiDiscovery = ({ discoveryId }: TGetPkiDiscoveryDTO) => {
  return useQuery({
    queryKey: pkiDiscoveryKeys.discovery(discoveryId),
    queryFn: () => fetchPkiDiscovery(discoveryId),
    enabled: Boolean(discoveryId)
  });
};

/** Reads the job's latest saved version once, without following it afterwards. */
export const useLoadPkiDiscovery = () => {
  const queryClient = useQueryClient();
  return (discoveryId: string) =>
    queryClient.fetchQuery({
      queryKey: pkiDiscoveryKeys.discovery(discoveryId),
      queryFn: () => fetchPkiDiscovery(discoveryId),
      staleTime: 0
    });
};

export const useGetLatestScan = ({ discoveryId }: TGetLatestScanDTO) => {
  return useQuery({
    queryKey: pkiDiscoveryKeys.latestScan(discoveryId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TPkiDiscoveryScan | null>(
        `/api/v1/cert-manager/discovery-jobs/${discoveryId}/latest-scan`
      );
      return data;
    },
    enabled: Boolean(discoveryId)
  });
};

export const useGetScanHistory = ({ discoveryId, offset = 0, limit = 25 }: TGetScanHistoryDTO) => {
  return useQuery({
    queryKey: pkiDiscoveryKeys.scanHistory({ discoveryId, offset, limit }),
    queryFn: async () => {
      const params = new URLSearchParams({
        offset: String(offset),
        limit: String(limit)
      });
      const { data } = await apiRequest.get<TGetScanHistoryResponse>(
        `/api/v1/cert-manager/discovery-jobs/${discoveryId}/scans?${params.toString()}`
      );
      return data;
    },
    enabled: Boolean(discoveryId),
    placeholderData: (previousData) => previousData
  });
};

export const useListPkiInstallations = (
  {
    projectId,
    discoveryId,
    certificateId,
    offset = 0,
    limit = 25,
    search
  }: TListPkiInstallationsDTO,
  options?: TPollingOptions
) => {
  return useQuery({
    queryKey: pkiInstallationKeys.listWithOpts({
      projectId,
      discoveryId,
      certificateId,
      offset,
      limit,
      search
    }),
    queryFn: async () => {
      const params = new URLSearchParams({
        projectId,
        offset: String(offset),
        limit: String(limit)
      });
      if (discoveryId) {
        params.append("discoveryId", discoveryId);
      }
      if (certificateId) {
        params.append("certificateId", certificateId);
      }
      if (search) {
        params.append("search", search);
      }
      const { data } = await apiRequest.get<TListPkiInstallationsResponse>(
        `/api/v1/cert-manager/installations?${params.toString()}`
      );
      return data;
    },
    enabled: Boolean(projectId),
    placeholderData: (previousData) => previousData,
    refetchInterval: options?.refetchInterval
  });
};

export const useGetPkiInstallation = (
  { installationId }: TGetPkiInstallationDTO,
  options?: { refetchInterval: (installation?: TPkiInstallation) => number | false }
) => {
  return useQuery({
    queryKey: pkiInstallationKeys.installation(installationId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TPkiInstallation>(
        `/api/v1/cert-manager/installations/${installationId}`
      );
      return data;
    },
    enabled: Boolean(installationId),
    refetchInterval: (query) => options?.refetchInterval(query.state.data) ?? false
  });
};
