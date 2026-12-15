import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { mcpConnectionKeys } from "./queries";
import { TMcpConnection, TRevokeMcpConnectionDTO } from "./types";

export const useRevokeMcpConnection = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ connectionId }: TRevokeMcpConnectionDTO) => {
      const { data } = await apiRequest.delete<{ connection: TMcpConnection }>(
        `/api/v1/organization/mcp-connections/${connectionId}`
      );
      return data.connection;
    },
    onSuccess: (_, { orgId }) =>
      queryClient.invalidateQueries({ queryKey: mcpConnectionKeys.all(orgId) })
  });
};
