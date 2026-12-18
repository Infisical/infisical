import { useMutation } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { TGenerateAuditLogFilterDTO, TGeneratedAuditLogFilter } from "./types";

export const useGenerateAuditLogFilter = () =>
  useMutation({
    mutationFn: async (dto: TGenerateAuditLogFilterDTO) => {
      const { data } = await apiRequest.post<TGeneratedAuditLogFilter>(
        "/api/v1/organization/audit-logs/generate-filter",
        dto
      );
      return data;
    }
  });
