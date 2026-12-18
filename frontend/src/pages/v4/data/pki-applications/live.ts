import { useQueries, useQuery } from "@tanstack/react-query";

import { useDeleteAlert, useUpdateAlert } from "@app/hooks/api/alerts/mutations";
import { useListAlerts } from "@app/hooks/api/alerts/queries";
import {
  useCreateApprovalPolicy,
  useDeleteApprovalPolicy,
  useUpdateApprovalPolicy
} from "@app/hooks/api/approvalPolicies/mutations";
import { approvalPolicyQuery } from "@app/hooks/api/approvalPolicies/queries";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/hooks/api/approvalPolicies/types";
import {
  useCancelCertificateRequest,
  useTriggerCertificateRequestValidation
} from "@app/hooks/api/certificates/mutations";
import { useListCertificateRequests } from "@app/hooks/api/certificates/queries";
import { useDeletePkiAlertV2 } from "@app/hooks/api/pkiAlertsV2/mutations";
import { useGetPkiAlertsV2 } from "@app/hooks/api/pkiAlertsV2/queries";
import {
  useAddPkiApplicationMember,
  useAddPkiApplicationUserMembers,
  useAttachPkiApplicationProfiles,
  useCreatePkiApplication,
  useDeletePkiApplication,
  useDetachPkiApplicationProfile,
  useRemovePkiApplicationMember,
  useUpdatePkiApplication,
  useUpdatePkiApplicationMemberRole
} from "@app/hooks/api/pkiApplications/mutations";
import {
  useGetPkiApplicationByName,
  useGetPkiApplicationPermissions,
  useListPkiApplicationMembers,
  useListPkiApplicationProfiles,
  useListPkiApplications
} from "@app/hooks/api/pkiApplications/queries";
import {
  fetchAllGroupIdentities,
  groupIdentitiesQueryKey
} from "@app/hooks/api/pkiResourceAccess/groupIdentities";
import { useTriggerPkiSyncSyncCertificates } from "@app/hooks/api/pkiSyncs/mutations";
import { useListPkiSyncs } from "@app/hooks/api/pkiSyncs/queries";
import { useListProjectIdentityMemberships } from "@app/hooks/api/projectIdentityMembership/queries";
import {
  useGetWorkspaceUsers,
  useListWorkspaceCertificates,
  useListWorkspaceGroups
} from "@app/hooks/api/projects/queries";
import { ProjectType } from "@app/hooks/api/projects/types";

import { useV4Session } from "../session/contract";
import type { MemberCandidate, PkiApplicationsAdapter } from "./contract";
import { enrollmentLive } from "./live-enrollment";

const candidates = <T>(
  query: { data?: T[]; isPending: boolean; error: unknown },
  toCandidate: (entry: T) => MemberCandidate
) => ({ data: query.data?.map(toCandidate), isPending: query.isPending, error: query.error });

const useJoinApplication = () => {
  const { user } = useV4Session();
  const addUserMembers = useAddPkiApplicationUserMembers();
  return {
    isPending: addUserMembers.isPending,
    mutateAsync: ({ applicationId }: { applicationId: string }) =>
      addUserMembers.mutateAsync({
        applicationId,
        userIds: [user.id],
        role: "admin"
      })
  };
};

export const pkiApplicationsLive: PkiApplicationsAdapter = {
  ...enrollmentLive,
  useApplications: useListPkiApplications,
  useApplicationByName: useGetPkiApplicationByName,
  useApplicationProfiles: useListPkiApplicationProfiles,
  useApplicationMembers: useListPkiApplicationMembers,
  useApplicationPermissions: useGetPkiApplicationPermissions,
  useApplicationCertificates: useListWorkspaceCertificates,
  useMemberCandidates: (projectId, enabled) => {
    const users = useGetWorkspaceUsers(projectId, true, undefined, { enabled });
    const identities = useListProjectIdentityMemberships(
      { projectId, projectType: ProjectType.CertificateManager, limit: 1000 },
      { enabled }
    );
    const groups = useListWorkspaceGroups(projectId, ProjectType.CertificateManager, { enabled });
    const groupIdentities = useQueries({
      queries: (groups.data ?? []).map((membership) => ({
        queryKey: groupIdentitiesQueryKey(membership.group.id),
        enabled,
        queryFn: () => fetchAllGroupIdentities(membership.group.id)
      }))
    });
    const identityError = [identities, groups].find(
      (query) => query.data === undefined && query.error
    )?.error;
    const identitiesLoaded = identities.data !== undefined && groups.data !== undefined;
    const identityById = new Map<string, MemberCandidate>();
    (identities.data?.identityMemberships ?? []).forEach(({ identity }) =>
      identityById.set(identity.id, { value: identity.id, label: identity.name })
    );
    groupIdentities
      .flatMap((query) => query.data ?? [])
      .forEach((identity) => {
        if (!identityById.has(identity.id))
          identityById.set(identity.id, { value: identity.id, label: identity.name });
      });
    return {
      users: candidates(users, ({ user }) => ({
        value: user.id,
        label:
          [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
          user.username ||
          user.email ||
          user.id
      })),
      identities: {
        data: identitiesLoaded ? [...identityById.values()] : undefined,
        isPending: !identitiesLoaded && !identityError,
        error: identityError ?? null
      },
      identityGroupMembers: groupIdentities,
      groups: candidates(groups, ({ group }) => ({ value: group.id, label: group.name }))
    };
  },
  useCertificateRequests: useListCertificateRequests,
  useApplicationSyncs: (projectId, applicationId) =>
    useListPkiSyncs(projectId, { enabled: Boolean(projectId), applicationId }),
  useApplicationPolicies: (applicationId) => {
    const listOf = (policyType: ApprovalPolicyType) => ({
      ...approvalPolicyQuery.list({
        policyType,
        scope: ApprovalPolicyScope.PkiApplication,
        scopeId: applicationId
      }),
      enabled: Boolean(applicationId)
    });
    const issuance = useQuery(listOf(ApprovalPolicyType.CertRequest));
    const revocation = useQuery(listOf(ApprovalPolicyType.CertRevocation));
    const deletion = useQuery(listOf(ApprovalPolicyType.CertDeletion));
    return {
      data:
        issuance.data && revocation.data && deletion.data
          ? [...issuance.data, ...revocation.data, ...deletion.data]
          : undefined,
      isPending: issuance.isPending || revocation.isPending || deletion.isPending,
      error: issuance.error ?? revocation.error ?? deletion.error
    };
  },
  useApplicationAlerts: (dto) => useListAlerts(dto, { enabled: Boolean(dto.resourceId) }),
  useLegacyAlerts: (applicationId) => {
    const query = useGetPkiAlertsV2({ applicationId, limit: 100 });
    return { data: query.data?.alerts, isPending: query.isPending, error: query.error };
  },
  useCreateApplication: useCreatePkiApplication,
  useUpdateApplication: useUpdatePkiApplication,
  useDeleteApplication: useDeletePkiApplication,
  useAttachProfiles: useAttachPkiApplicationProfiles,
  useDetachProfile: useDetachPkiApplicationProfile,
  useAddMember: useAddPkiApplicationMember,
  useAddUserMembers: useAddPkiApplicationUserMembers,
  useJoinApplication,
  useUpdateMemberRole: useUpdatePkiApplicationMemberRole,
  useRemoveMember: useRemovePkiApplicationMember,
  useCancelCertificateRequest,
  useTriggerRequestValidation: useTriggerCertificateRequestValidation,
  useTriggerSync: useTriggerPkiSyncSyncCertificates,
  useCreatePolicy: useCreateApprovalPolicy,
  useUpdatePolicy: useUpdateApprovalPolicy,
  useDeletePolicy: useDeleteApprovalPolicy,
  useUpdateAlert,
  useDeleteAlert,
  useDeleteLegacyAlert: useDeletePkiAlertV2
};
