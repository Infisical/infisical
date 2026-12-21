import { useQuery } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { apiRequest } from "@app/config/request";

import { getPkiDiscoveryListRefetchInterval, getPkiDiscoveryRefetchInterval } from "./polling";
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
  discovery: (discoveryId: string) => [...pkiDiscoveryKeys.all, "detail", discoveryId] as const,
  latestScan: (discoveryId: string) =>
    [...pkiDiscoveryKeys.all, "latestScan", discoveryId] as const,
  scanHistoryByDiscovery: (discoveryId: string) =>
    [...pkiDiscoveryKeys.all, "scanHistory", discoveryId] as const,
  scanHistory: (filters: TGetScanHistoryDTO) =>
    [...pkiDiscoveryKeys.scanHistoryByDiscovery(filters.discoveryId), filters] as const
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
      return data;
    },
    enabled: Boolean(projectId),
    placeholderData: (previousData) => previousData,
    refetchInterval: (query) => getPkiDiscoveryListRefetchInterval(query.state.data, query)
  });
};

// The job was deleted, or this user can no longer see it, so polling can't bring it back.
const isJobMissing = (error: unknown) =>
  isAxiosError(error) && (error.response?.status === 404 || error.response?.status === 403);

export const useGetPkiDiscovery = ({ discoveryId }: TGetPkiDiscoveryDTO) => {
  return useQuery({
    queryKey: pkiDiscoveryKeys.discovery(discoveryId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TPkiDiscovery>(
        `/api/v1/cert-manager/discovery-jobs/${discoveryId}`
      );
      return data;
    },
    enabled: Boolean(discoveryId),
    refetchInterval: (query) =>
      !isJobMissing(query.state.error) && getPkiDiscoveryRefetchInterval(query.state.data, query)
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

export const useGetScanHistory = (
  { discoveryId, offset = 0, limit = 25 }: TGetScanHistoryDTO,
  options?: TPollingOptions
) => {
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
    placeholderData: (previousData) => previousData,
    refetchInterval: options?.refetchInterval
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
