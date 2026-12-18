import { useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import {
  TDynamicSecretOAuthConnectionListItem,
  TDynamicSecretOAuthConnectionLocation,
  TListDynamicSecretOAuthConnectionsDTO
} from "./types";

export const dynamicSecretOAuthConnectionKeys = {
  all: ({
    dynamicSecretName,
    projectSlug,
    environmentSlug,
    path
  }: TDynamicSecretOAuthConnectionLocation) =>
    [
      { dynamicSecretName, projectSlug, environmentSlug, path },
      "dynamic-secret-oauth-connections"
    ] as const,
  list: ({ offset, limit, search, ...location }: TListDynamicSecretOAuthConnectionsDTO) =>
    [...dynamicSecretOAuthConnectionKeys.all(location), { offset, limit, search }] as const
};

export const useListDynamicSecretOAuthConnections = (
  dto: TListDynamicSecretOAuthConnectionsDTO,
  { enabled = true }: { enabled?: boolean } = {}
) => {
  const { dynamicSecretName, projectSlug, environmentSlug, path, offset, limit, search } = dto;

  return useQuery({
    queryKey: dynamicSecretOAuthConnectionKeys.list(dto),
    enabled: Boolean(dynamicSecretName && projectSlug && environmentSlug && path && enabled),
    // token expiry and status change on every refresh and lease
    staleTime: 0,
    placeholderData: (previousData) => previousData,
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        connections: TDynamicSecretOAuthConnectionListItem[];
        totalCount: number;
      }>(`/api/v1/dynamic-secrets/${encodeURIComponent(dynamicSecretName)}/oauth-connections`, {
        params: {
          projectSlug,
          environmentSlug,
          path,
          offset,
          limit,
          search: search || undefined
        }
      });
      return data;
    }
  });
};
