import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { approvalPolicyQuery } from "@app/hooks/api/approvalPolicies/queries";
import { pkiApplicationKeys } from "@app/hooks/api/pkiApplications/queries";
import { ApiErrorTypes } from "@app/hooks/api/types";

import { pkiResourceAccessKeys } from "../pkiResourceAccess/queries";
import { PkiResourceType } from "../pkiResourceAccess/types";
import { certificateProfileKeys } from "./queries";
import {
  TCertificateProfile,
  TCreateCertificateProfileDTO,
  TDeleteCertificateProfileDTO,
  TUpdateCertificateProfileDTO
} from "./types";

export const useCreateCertificateProfile = () => {
  const queryClient = useQueryClient();

  return useMutation<TCertificateProfile, object, TCreateCertificateProfileDTO>({
    meta: { handledErrorCodes: [ApiErrorTypes.ConflictError] },
    mutationFn: async (data) => {
      const { data: response } = await apiRequest.post<{
        certificateProfile: TCertificateProfile;
      }>("/api/v1/cert-manager/certificate-profiles", data);
      return response.certificateProfile;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: certificateProfileKeys.lists()
      });
      queryClient.invalidateQueries({ queryKey: pkiApplicationKeys.all });
      queryClient.invalidateQueries({
        queryKey: pkiResourceAccessKeys.myRoles(PkiResourceType.CertificateProfile)
      });
    }
  });
};

export const useUpdateCertificateProfile = () => {
  const queryClient = useQueryClient();

  return useMutation<TCertificateProfile, object, TUpdateCertificateProfileDTO>({
    meta: { handledErrorCodes: [ApiErrorTypes.ConflictError] },
    mutationFn: async ({ profileId, ...data }) => {
      const { data: response } = await apiRequest.patch<{
        certificateProfile: TCertificateProfile;
      }>(`/api/v1/cert-manager/certificate-profiles/${profileId}`, data);
      return response.certificateProfile;
    },
    onSuccess: (_, { profileId }) => {
      queryClient.invalidateQueries({
        queryKey: certificateProfileKeys.lists()
      });
      queryClient.invalidateQueries({
        queryKey: certificateProfileKeys.getById(profileId)
      });
      queryClient.invalidateQueries({ queryKey: pkiApplicationKeys.all });
      queryClient.invalidateQueries({ queryKey: approvalPolicyQuery.allKey() });
    }
  });
};

export const useDeleteCertificateProfile = () => {
  const queryClient = useQueryClient();

  return useMutation<TCertificateProfile, object, TDeleteCertificateProfileDTO>({
    mutationFn: async ({ profileId }) => {
      const { data: response } = await apiRequest.delete<{
        certificateProfile: TCertificateProfile;
      }>(`/api/v1/cert-manager/certificate-profiles/${profileId}`);
      return response.certificateProfile;
    },
    onSuccess: (_, { profileId }) => {
      queryClient.invalidateQueries({
        queryKey: certificateProfileKeys.lists()
      });
      queryClient.removeQueries({
        queryKey: certificateProfileKeys.getById(profileId)
      });
      queryClient.invalidateQueries({ queryKey: pkiApplicationKeys.all });
      queryClient.invalidateQueries({ queryKey: approvalPolicyQuery.allKey() });
    }
  });
};
