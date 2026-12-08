import { useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { TListMcpConnectionsDTO, TMcpConnection } from "./types";

export const mcpConnectionKeys = {
  all: (orgId: string) => [{ orgId }, "mcp-connections"] as const,
  list: ({ orgId, ...params }: TListMcpConnectionsDTO) =>
    [...mcpConnectionKeys.all(orgId), params] as const
};

export const useListMcpConnections = (
  dto: TListMcpConnectionsDTO,
  { enabled = true }: { enabled?: boolean } = {}
) =>
  useQuery({
    enabled,
    queryKey: mcpConnectionKeys.list(dto),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        connections: TMcpConnection[];
        totalCount: number;
      }>("/api/v1/organization/mcp-connections", {
        params: { offset: dto.offset, limit: dto.limit, search: dto.search || undefined }
      });
      return data;
    },
    placeholderData: (previousData) => previousData
  });
