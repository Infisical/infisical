import { TAgentVaultProxyScoped } from "../agent-vault-proxy/agent-vault-proxy-types";

export type TListMcpGatewaysDTO = TAgentVaultProxyScoped & {
  search?: string;
  orderBy: "name" | "createdAt";
  orderDirection: "asc" | "desc";
  limit: number;
  offset: number;
};

export type TCreateMcpGatewayDTO = TAgentVaultProxyScoped & {
  name: string;
  description?: string | null;
  publicUrl: string;
  pollInterval?: number;
};

export type TUpdateMcpGatewayDTO = TAgentVaultProxyScoped & {
  mcpGatewayId: string;
  name?: string;
  description?: string | null;
  publicUrl?: string;
  pollInterval?: number;
  enabled?: boolean;
};

export type TMcpGatewayByIdDTO = TAgentVaultProxyScoped & { mcpGatewayId: string };
