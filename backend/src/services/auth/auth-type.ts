import { AuthTokenType } from "@app/lib/auth/actor-types";

export type TGatewayAccessTokenJwtPayload = {
  authTokenType: AuthTokenType.GATEWAY_ACCESS_TOKEN;
  gatewayId: string;
  orgId: string;
  tokenVersion: number;
};

export type TRelayAccessTokenJwtPayload = {
  authTokenType: AuthTokenType.RELAY_ACCESS_TOKEN;
  relayId: string;
  orgId: string;
  tokenVersion: number;
};

export type TKmipServerAccessTokenJwtPayload = {
  authTokenType: AuthTokenType.KMIP_SERVER_ACCESS_TOKEN;
  kmipServerId: string;
  orgId: string;
  tokenVersion: number;
};

export type TAgentVaultProxyAccessTokenJwtPayload = {
  authTokenType: AuthTokenType.AGENT_VAULT_PROXY_ACCESS_TOKEN;
  agentVaultProxyId: string;
  orgId: string;
  tokenVersion: number;
};
