import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { dynamicSecretLeaseKeys } from "../dynamicSecretLease/queries";
import { dynamicSecretOAuthConnectionKeys } from "./queries";
import {
  TAuthorizeDynamicSecretOAuthConnectionDTO,
  TCompleteDynamicSecretOAuthCallbackDTO,
  TCompleteDynamicSecretOAuthCallbackResponse,
  TDeleteDynamicSecretOAuthConnectionDTO,
  TDeleteDynamicSecretOAuthConnectionResponse
} from "./types";

export const useAuthorizeDynamicSecretOAuthConnection = () =>
  useMutation({
    mutationFn: async ({
      dynamicSecretName,
      projectSlug,
      environmentSlug,
      path
    }: TAuthorizeDynamicSecretOAuthConnectionDTO) => {
      const { data } = await apiRequest.post<{ authorizationUrl: string }>(
        `/api/v1/dynamic-secrets/${encodeURIComponent(dynamicSecretName)}/oauth/authorize`,
        { projectSlug, environmentSlug, path }
      );
      return data;
    }
  });

export const useCompleteDynamicSecretOAuthCallback = () =>
  useMutation({
    // The callback page shows every outcome itself.
    meta: { skipErrorToast: true },
    mutationFn: async (dto: TCompleteDynamicSecretOAuthCallbackDTO) => {
      const { data } = await apiRequest.post<TCompleteDynamicSecretOAuthCallbackResponse>(
        "/api/v1/dynamic-secrets/oauth/callback",
        dto
      );
      return data;
    }
  });

export const useDeleteDynamicSecretOAuthConnection = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      dynamicSecretName,
      connectionId,
      projectSlug,
      environmentSlug,
      path
    }: TDeleteDynamicSecretOAuthConnectionDTO) => {
      const { data } = await apiRequest.delete<TDeleteDynamicSecretOAuthConnectionResponse>(
        `/api/v1/dynamic-secrets/${encodeURIComponent(dynamicSecretName)}/oauth-connections/${encodeURIComponent(connectionId)}`,
        { data: { projectSlug, environmentSlug, path } }
      );
      return data;
    },
    onSuccess: (_, { dynamicSecretName, projectSlug, environmentSlug, path }) => {
      const location = { dynamicSecretName, projectSlug, environmentSlug, path };
      queryClient.invalidateQueries({ queryKey: dynamicSecretOAuthConnectionKeys.all(location) });
      queryClient.invalidateQueries({ queryKey: dynamicSecretLeaseKeys.list(location) });
    }
  });
};
