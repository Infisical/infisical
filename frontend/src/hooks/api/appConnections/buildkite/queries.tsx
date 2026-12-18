import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { appConnectionKeys } from "@app/hooks/api/appConnections";

import { TBuildkiteCluster, TBuildkiteOrganization, TBuildkitePipeline } from "./types";

const buildkiteConnectionKeys = {
  all: [...appConnectionKeys.all, "buildkite"] as const,
  listOrganizations: (connectionId: string) =>
    [...buildkiteConnectionKeys.all, "organizations", connectionId] as const,
  listClusters: (connectionId: string, organizationSlug: string) =>
    [...buildkiteConnectionKeys.all, "clusters", connectionId, organizationSlug] as const,
  listPipelines: (connectionId: string, organizationSlug: string, clusterId: string) =>
    [
      ...buildkiteConnectionKeys.all,
      "pipelines",
      connectionId,
      organizationSlug,
      clusterId
    ] as const
};

export const useBuildkiteConnectionListOrganizations = (
  connectionId: string,
  options?: Omit<
    UseQueryOptions<
      TBuildkiteOrganization[],
      unknown,
      TBuildkiteOrganization[],
      ReturnType<typeof buildkiteConnectionKeys.listOrganizations>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: buildkiteConnectionKeys.listOrganizations(connectionId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ organizations: TBuildkiteOrganization[] }>(
        `/api/v1/app-connections/buildkite/${connectionId}/organizations`
      );

      return data.organizations;
    },
    ...options
  });
};

export const useBuildkiteConnectionListClusters = (
  connectionId: string,
  organizationSlug: string,
  options?: Omit<
    UseQueryOptions<
      TBuildkiteCluster[],
      unknown,
      TBuildkiteCluster[],
      ReturnType<typeof buildkiteConnectionKeys.listClusters>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: buildkiteConnectionKeys.listClusters(connectionId, organizationSlug),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ clusters: TBuildkiteCluster[] }>(
        `/api/v1/app-connections/buildkite/${connectionId}/organizations/${encodeURIComponent(
          organizationSlug
        )}/clusters`
      );

      return data.clusters;
    },
    ...options
  });
};

export const useBuildkiteConnectionListPipelines = (
  connectionId: string,
  organizationSlug: string,
  clusterId: string,
  options?: Omit<
    UseQueryOptions<
      TBuildkitePipeline[],
      unknown,
      TBuildkitePipeline[],
      ReturnType<typeof buildkiteConnectionKeys.listPipelines>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: buildkiteConnectionKeys.listPipelines(connectionId, organizationSlug, clusterId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ pipelines: TBuildkitePipeline[] }>(
        `/api/v1/app-connections/buildkite/${connectionId}/organizations/${encodeURIComponent(
          organizationSlug
        )}/clusters/${encodeURIComponent(clusterId)}/pipelines`
      );

      return data.pipelines;
    },
    ...options
  });
};
