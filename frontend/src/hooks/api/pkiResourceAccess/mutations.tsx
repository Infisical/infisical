import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { pkiResourceAccessKeys, pkiResourceAccessUrl } from "./queries";
import {
  TGrantPkiResourceAccessDTO,
  TPkiResourceAccessGrant,
  TRevokePkiResourceAccessDTO,
  TUpdatePkiResourceAccessDTO
} from "./types";

export const useGrantPkiResourceAccess = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ resourceType, resourceId, ...body }: TGrantPkiResourceAccessDTO) => {
      const { data } = await apiRequest.post<{ grant: TPkiResourceAccessGrant }>(
        pkiResourceAccessUrl(resourceType, resourceId),
        body
      );
      return data.grant;
    },
    onSuccess: (_, { resourceType, resourceId }) => {
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.list(resourceType, resourceId)
      });
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.myRoles(resourceType)
      });
    }
  });
};

export const useUpdatePkiResourceAccess = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      resourceType,
      resourceId,
      membershipId,
      ...body
    }: TUpdatePkiResourceAccessDTO) => {
      const { data } = await apiRequest.patch<{ grant: TPkiResourceAccessGrant }>(
        `${pkiResourceAccessUrl(resourceType, resourceId)}/${membershipId}`,
        body
      );
      return data.grant;
    },
    onSuccess: (_, { resourceType, resourceId }) => {
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.list(resourceType, resourceId)
      });
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.myRoles(resourceType)
      });
    }
  });
};

export const useRevokePkiResourceAccess = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ resourceType, resourceId, membershipId }: TRevokePkiResourceAccessDTO) => {
      const { data } = await apiRequest.delete<{ membershipId: string }>(
        `${pkiResourceAccessUrl(resourceType, resourceId)}/${membershipId}`
      );
      return data;
    },
    onSuccess: (_, { resourceType, resourceId }) => {
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.list(resourceType, resourceId)
      });
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.myRoles(resourceType)
      });
    }
  });
};
