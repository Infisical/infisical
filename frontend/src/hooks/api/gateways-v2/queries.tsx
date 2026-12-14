import { useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { TGatewayConnectedResources, TGatewayV2WithAuthMethod } from "./types";
import { getGatewayDiagnosis } from "./utils";

export const gatewaysV2QueryKeys = {
  allKey: () => ["gateways-v2"],
  connectedResourcesKey: (gatewayId: string) => [
    ...gatewaysV2QueryKeys.allKey(),
    "connected-resources",
    gatewayId
  ],
  connectedResources: (gatewayId: string) => ({
    queryKey: gatewaysV2QueryKeys.connectedResourcesKey(gatewayId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGatewayConnectedResources>(
        `/api/v2/gateways/${gatewayId}/resources`
      );
      return data;
    },
    enabled: Boolean(gatewayId)
  }),
  byIdKey: (gatewayId: string) => [...gatewaysV2QueryKeys.allKey(), "by-id", gatewayId],
  byId: (gatewayId: string) => ({
    queryKey: gatewaysV2QueryKeys.byIdKey(gatewayId),
    // Auth-method state can change via PATCH from this same view, so don't cache.
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      const { data } = await apiRequest.get<TGatewayV2WithAuthMethod>(
        `/api/v3/gateways/${gatewayId}`
      );
      return data;
    },
    enabled: Boolean(gatewayId)
  })
};

export const useGetGatewayConnectedResources = (gatewayId: string) => {
  return useQuery(gatewaysV2QueryKeys.connectedResources(gatewayId));
};

const GATEWAY_REFETCH_MS = 30_000;

export const useGetGatewayV2ById = (gatewayId: string) => {
  return useQuery({
    ...gatewaysV2QueryKeys.byId(gatewayId),
    // Refresh while a diagnosis is shown, or while a new gateway waits for its first connection.
    refetchInterval: (query) => {
      const gateway = query.state.data;
      if (!gateway) return false;
      const awaitingFirstConnection = !gateway.relayId && !gateway.directAddress;
      return awaitingFirstConnection || getGatewayDiagnosis(gateway).show
        ? GATEWAY_REFETCH_MS
        : false;
    }
  });
};
