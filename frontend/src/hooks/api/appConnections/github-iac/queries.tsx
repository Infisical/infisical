import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { appConnectionKeys } from "@app/hooks/api/appConnections";

import {
  TGitHubIacConnectionBranch,
  TGitHubIacConnectionListBranchesResponse,
  TGitHubIacConnectionListRepositoriesResponse,
  TGitHubIacConnectionRepository
} from "./types";

const githubIacConnectionKeys = {
  all: [...appConnectionKeys.all, "github-iac"] as const,
  listRepositories: (connectionId: string) =>
    [...githubIacConnectionKeys.all, "repositories", connectionId] as const,
  listBranches: (connectionId: string, repository: string) =>
    [...githubIacConnectionKeys.all, "branches", connectionId, repository] as const
};

export const useGitHubIacConnectionListRepositories = (
  connectionId: string,
  options?: Omit<
    UseQueryOptions<
      TGitHubIacConnectionRepository[],
      unknown,
      TGitHubIacConnectionRepository[],
      ReturnType<typeof githubIacConnectionKeys.listRepositories>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: githubIacConnectionKeys.listRepositories(connectionId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGitHubIacConnectionListRepositoriesResponse>(
        `/api/v1/app-connections/github-iac/${connectionId}/repositories`
      );

      return data.repositories;
    },
    ...options
  });
};

export const useGitHubIacConnectionListBranches = (
  connectionId: string,
  repository: string,
  options?: Omit<
    UseQueryOptions<
      TGitHubIacConnectionBranch[],
      unknown,
      TGitHubIacConnectionBranch[],
      ReturnType<typeof githubIacConnectionKeys.listBranches>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: githubIacConnectionKeys.listBranches(connectionId, repository),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGitHubIacConnectionListBranchesResponse>(
        `/api/v1/app-connections/github-iac/${connectionId}/branches`,
        { params: { repository } }
      );

      return data.branches;
    },
    ...options
  });
};
