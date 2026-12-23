import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { apiRequest } from "@app/config/request";
import { onRequestError } from "@app/hooks/api/reactQuery";
import { TReactQueryOptions } from "@app/types/reactQuery";

import {
  AuditLog,
  AuditLogPostgresStorageStatus,
  TExportAuditLogsDTO,
  TExportAuditLogsFilter,
  TExportAuditLogsResult,
  TGetAuditLogsFilter
} from "./types";

export const auditLogKeys = {
  getAuditLogs: (projectId: string | null, filters: TGetAuditLogsFilter) =>
    [{ projectId, filters }, "audit-logs"] as const,
  postgresStorageStatus: ["audit-logs-postgres-storage-status"] as const
};

export const serializeAuditLogFilterParams = (
  filters: TExportAuditLogsFilter,
  projectId?: string | null
) => ({
  ...filters,
  startDate: filters.startDate.toISOString(),
  endDate: filters.endDate.toISOString(),
  ...(filters.eventMetadata && Object.keys(filters.eventMetadata).length
    ? {
        eventMetadata: Object.entries(filters.eventMetadata)
          .map(([key, value]) => `${key}=${value}`)
          .join(",")
      }
    : {}),
  ...(filters.eventType?.length ? { eventType: filters.eventType.join(",") } : {}),
  ...(filters.eventClass?.length ? { eventClass: filters.eventClass.join(",") } : {}),
  ...(projectId ? { projectId } : {})
});

export const useGetAuditLogs = (
  filters: TGetAuditLogsFilter,
  projectId: string | null,
  options: TReactQueryOptions["options"] = {}
) => {
  return useInfiniteQuery({
    initialPageParam: 0,
    queryKey: auditLogKeys.getAuditLogs(projectId, filters),
    queryFn: async ({ pageParam }) => {
      try {
        const { limit, ...rest } = filters;
        const { data } = await apiRequest.get<{ auditLogs: AuditLog[] }>(
          "/api/v1/organization/audit-logs",
          {
            params: {
              ...serializeAuditLogFilterParams(rest, projectId),
              limit,
              offset: pageParam
            }
          }
        );
        return data.auditLogs;
      } catch (error) {
        onRequestError(error);
        return [];
      }
    },
    getNextPageParam: (lastPage, pages) =>
      lastPage.length !== 0 ? pages.length * filters.limit : undefined,
    placeholderData: (prev) => prev,
    ...options
  });
};

const fetchAuditLogPostgresStorageStatus = async () => {
  const { data } = await apiRequest.get<AuditLogPostgresStorageStatus>(
    "/api/v1/organization/audit-logs/postgres-storage-status"
  );
  return data;
};

const parseExportFilename = (contentDisposition: unknown, fallbackExtension: string) => {
  if (typeof contentDisposition === "string") {
    const match = /filename="([^"]+)"/.exec(contentDisposition);
    if (match?.[1]) return match[1];
  }
  return `audit-logs-${new Date().toISOString().slice(0, 10)}.${fallbackExtension}`;
};

export const exportAuditLogs = async ({
  filters,
  format
}: TExportAuditLogsDTO): Promise<TExportAuditLogsResult> => {
  try {
    const response = await apiRequest.get<Blob>("/api/v1/organization/audit-logs/export", {
      params: {
        ...serializeAuditLogFilterParams(filters, filters.projectId),
        format
      },
      responseType: "blob"
    });
    const rawCount = Number(response.headers["x-audit-log-export-count"]);
    return {
      blob: response.data,
      filename: parseExportFilename(response.headers["content-disposition"], format),
      exportedCount: Number.isFinite(rawCount) ? rawCount : 0,
      truncated: response.headers["x-audit-log-export-truncated"] === "true"
    };
  } catch (error) {
    if (isAxiosError(error)) {
      if (!error.response) {
        throw new Error("Check your connection and try again.");
      }
      const serverMessage: unknown = (error.response.data as { message?: unknown } | undefined)
        ?.message;
      if (!serverMessage) {
        throw new Error("The export request failed. Try again.");
      }
    }
    throw error;
  }
};

export const useGetAuditLogPostgresStorageStatus = () => {
  return useQuery({
    queryKey: auditLogKeys.postgresStorageStatus,
    queryFn: fetchAuditLogPostgresStorageStatus
  });
};
