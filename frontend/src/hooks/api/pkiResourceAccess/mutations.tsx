import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { caKeys } from "@app/hooks/api/ca/queries";

import { pkiResourceAccessKeys, pkiResourceAccessUrl } from "./queries";
import {
  PkiResourceType,
  TGrantPkiResourceAccessDTO,
  TPkiResourceAccessGrant,
  TRevokePkiResourceAccessDTO,
  TUpdatePkiResourceAccessDTO
} from "./types";

const invalidateResourceAccess = (
  queryClient: ReturnType<typeof useQueryClient>,
  resourceType: PkiResourceType,
  resourceId: string
) => {
  queryClient.invalidateQueries({
    queryKey: pkiResourceAccessKeys.list(resourceType, resourceId)
  });
  queryClient.invalidateQueries({
    queryKey: pkiResourceAccessKeys.myRoles(resourceType)
  });
  if (resourceType === PkiResourceType.CertificateAuthority) {
    queryClient.invalidateQueries({ queryKey: caKeys.listCasByProjectId(true) });
  } else if (resourceType === PkiResourceType.CertificatePolicy) {
    queryClient.invalidateQueries({ queryKey: ["list-certificate-policies"] });
  }
};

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
      invalidateResourceAccess(queryClient, resourceType, resourceId);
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
      invalidateResourceAccess(queryClient, resourceType, resourceId);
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
      invalidateResourceAccess(queryClient, resourceType, resourceId);
    }
  });
};
