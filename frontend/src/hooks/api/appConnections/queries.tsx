import { useMemo } from "react";
import { useQueries, useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  TAppConnection,
  TAppConnectionOptions,
  TAvailableAppConnection,
  TAvailableAppConnectionsResponse,
  TListAppConnections
} from "@app/hooks/api/appConnections/types";
import {
  TAppConnectionOption,
  TAppConnectionOptionMap
} from "@app/hooks/api/appConnections/types/app-options";
import { ProjectType } from "@app/hooks/api/projects/types";

export const appConnectionKeys = {
  all: ["app-connection"] as const,
  options: (projectType?: ProjectType) =>
    [...appConnectionKeys.all, "options", ...(projectType ? [projectType] : [])] as const,
  list: (projectId?: string | null) =>
    [...appConnectionKeys.all, "list", ...(projectId ? [projectId] : [])] as const,
  listAvailable: (app: AppConnection, projectId?: string | null) =>
    [...appConnectionKeys.all, app, "list-available", ...(projectId ? [projectId] : [])] as const
};

export const useAppConnectionOptions = (
  projectType?: ProjectType,
  options?: Omit<
    UseQueryOptions<
      TAppConnectionOption[],
      unknown,
      TAppConnectionOption[],
      ReturnType<typeof appConnectionKeys.options>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: appConnectionKeys.options(projectType),
    queryFn: async () => {
      const { data } = await apiRequest.get<TAppConnectionOptions>(
        "/api/v1/app-connections/options",
        { params: { projectType } }
      );

      return data.appConnectionOptions;
    },
    ...options
  });
};

export const useGetAppConnectionOption = <T extends AppConnection>(app: T) => {
  const { data: options = [], isPending } = useAppConnectionOptions();

  return useMemo(() => {
    const foundOption = options.find((opt) => opt.app === app);
    return {
      option: (foundOption as TAppConnectionOptionMap[T]) ?? {},
      isLoading: isPending
    };
  }, [options, app, isPending]);
};

export const useListAppConnections = (
  projectId?: string,
  options?: Omit<
    UseQueryOptions<
      TAppConnection[],
      unknown,
      TAppConnection[],
      ReturnType<typeof appConnectionKeys.list>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: appConnectionKeys.list(projectId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TListAppConnections<TAppConnection>>(
        "/api/v1/app-connections",
        { params: { projectId } }
      );

      return data.appConnections;
    },
    ...options
  });
};

export const fetchAvailableAppConnections = async (app: AppConnection, projectId?: string) => {
  const { data } = await apiRequest.get<TAvailableAppConnectionsResponse>(
    `/api/v1/app-connections/${app}/available`,
    { params: { projectId } }
  );

  return data.appConnections;
};

export const useListAvailableAppConnectionsForApps = (
  apps: AppConnection[],
  projectId?: string
) => {
  const results = useQueries({
    queries: apps.map((app) => ({
      queryKey: appConnectionKeys.listAvailable(app, projectId),
      queryFn: () => fetchAvailableAppConnections(app, projectId)
    }))
  });

  return {
    connections: apps.flatMap((app, index) =>
      (results[index].data ?? []).map((connection) => ({ ...connection, app }))
    ),
    isPending: results.some((result) => result.isPending),
    error: results.find((result) => result.error)?.error ?? null
  };
};

export const useListAvailableAppConnections = (
  app: AppConnection,
  projectId: string | undefined,
  options?: Omit<
    UseQueryOptions<
      TAvailableAppConnection[],
      unknown,
      TAvailableAppConnection[],
      ReturnType<typeof appConnectionKeys.listAvailable>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: appConnectionKeys.listAvailable(app, projectId),
    queryFn: () => fetchAvailableAppConnections(app, projectId),
    ...options
  });
};
