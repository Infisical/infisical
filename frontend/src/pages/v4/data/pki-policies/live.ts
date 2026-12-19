import { useQueries } from "@tanstack/react-query";

import { useGetAdcsTemplates, useGetAzureAdcsTemplates } from "@app/hooks/api/ca/queries";
import {
  useCreateCertificatePolicy,
  useDeleteCertificatePolicy,
  useUpdateCertificatePolicy
} from "@app/hooks/api/certificatePolicies/mutations";
import {
  useGetCertificatePolicyById,
  useListCertificatePolicies
} from "@app/hooks/api/certificatePolicies/queries";
import {
  useCreateCertificateProfile,
  useDeleteCertificateProfile,
  useUpdateCertificateProfile
} from "@app/hooks/api/certificateProfiles/mutations";
import {
  useGetCertificateProfileById,
  useListCertificateProfiles
} from "@app/hooks/api/certificateProfiles/queries";
import {
  useGetMyPkiResourceRoles,
  useGetPkiResourceAccess,
  useGrantPkiResourceAccess,
  useRevokePkiResourceAccess,
  useUpdatePkiResourceAccess
} from "@app/hooks/api/pkiResourceAccess";
import {
  fetchAllGroupUserIds,
  groupUserIdsQueryKey
} from "@app/hooks/api/pkiResourceAccess/groupIdentities";
import { useGetOrgSubscription } from "@app/hooks/api/subscriptions/queries";

import type { PkiPoliciesAdapter } from "./contract";

export const pkiPoliciesLive: PkiPoliciesAdapter = {
  usePolicies: useListCertificatePolicies,
  usePolicy: useGetCertificatePolicyById,
  useCreatePolicy: useCreateCertificatePolicy,
  useUpdatePolicy: useUpdateCertificatePolicy,
  useDeletePolicy: useDeleteCertificatePolicy,
  useProfiles: useListCertificateProfiles,
  useProfile: useGetCertificateProfileById,
  useCreateProfile: useCreateCertificateProfile,
  useUpdateProfile: useUpdateCertificateProfile,
  useDeleteProfile: useDeleteCertificateProfile,
  useAzureAdcsTemplates: useGetAzureAdcsTemplates,
  useAdcsTemplates: useGetAdcsTemplates,
  useSubscription: (orgId) => useGetOrgSubscription({ orgID: orgId }),
  useResourceAccess: useGetPkiResourceAccess,
  useMyResourceRoles: useGetMyPkiResourceRoles,
  useGroupUserIds: (groupIds, enabled) =>
    useQueries({
      queries: groupIds.map((groupId) => ({
        queryKey: groupUserIdsQueryKey(groupId),
        enabled,
        queryFn: () => fetchAllGroupUserIds(groupId)
      }))
    }).map((query, i) => ({ groupId: groupIds[i], data: query.data, error: query.error })),
  useGrantResourceAccess: useGrantPkiResourceAccess,
  useUpdateResourceAccess: useUpdatePkiResourceAccess,
  useRevokeResourceAccess: useRevokePkiResourceAccess
};
