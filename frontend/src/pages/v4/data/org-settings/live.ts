import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import {
  useGetOrgAiConfig,
  useListAnthropicModels,
  useListOrgAnthropicConnections,
  useUpdateOrgAiConfig
} from "@app/hooks/api/ai";
import {
  certManagerInstanceKeys,
  type TCertManagerLegacyInstancesResponse,
  useExportCertManagerProject,
  useSetCertManagerActiveProject
} from "@app/hooks/api/certManagerInstance";
import {
  useAddExternalKms,
  useExternalKmsFetchGcpKeys,
  useRemoveExternalKms,
  useUpdateExternalKms
} from "@app/hooks/api/kms/mutations";
import { useGetExternalKmsById, useGetExternalKmsList } from "@app/hooks/api/kms/queries";
import { ExternalKmsProvider, KmsGcpKeyFetchAuthType } from "@app/hooks/api/kms/types";
import { useListMcpConnections, useRevokeMcpConnection } from "@app/hooks/api/mcpConnections";
import { useDeleteWorkspace } from "@app/hooks/api/projects/queries";
import {
  subOrganizationsQuery,
  useCreateSubOrganization,
  useDeleteSubOrganization,
  useJoinSubOrganization,
  useUpdateSubOrganization
} from "@app/hooks/api/subOrganizations";
import { useGetOrgSubscription } from "@app/hooks/api/subscriptions/queries";
import { useCreateMicrosoftTeamsIntegration } from "@app/hooks/api/workflowIntegrations/mutation";

import { useOrgId } from "../../access/permissions";
import type { OrgSettingsAdapter } from "./contract";

export const orgSettingsLive: OrgSettingsAdapter = {
  useEntitlements: (orgId) => useGetOrgSubscription({ orgID: orgId }),

  useExternalKmsList: (orgId, options) => useGetExternalKmsList(orgId, options),
  useExternalKms: useGetExternalKmsById,
  useAddExternalKms: () => useAddExternalKms(useOrgId()),
  useUpdateExternalKms: () => {
    const orgId = useOrgId();
    const updates: Record<ExternalKmsProvider, ReturnType<typeof useUpdateExternalKms>> = {
      [ExternalKmsProvider.Aws]: useUpdateExternalKms(orgId, ExternalKmsProvider.Aws),
      [ExternalKmsProvider.Gcp]: useUpdateExternalKms(orgId, ExternalKmsProvider.Gcp),
      [ExternalKmsProvider.Azure]: useUpdateExternalKms(orgId, ExternalKmsProvider.Azure)
    };
    return {
      mutateAsync: ({ provider, ...dto }) => updates[provider].mutateAsync(dto),
      isPending: Object.values(updates).some((update) => update.isPending)
    };
  },
  useRemoveExternalKms: () => useRemoveExternalKms(useOrgId()),
  useFetchGcpKeys: () => useExternalKmsFetchGcpKeys(useOrgId()),
  useSavedGcpKeys: (params) =>
    useQuery({
      queryKey: ["external-kms-gcp-keys", params],
      queryFn: async () => {
        const { data } = await apiRequest.post<{ keys: string[] }>(
          "/api/v1/external-kms/gcp/keys",
          {
            authMethod: KmsGcpKeyFetchAuthType.Kms,
            region: params?.gcpRegion,
            kmsId: params?.kmsId
          }
        );
        return data;
      },
      enabled: Boolean(params),
      gcTime: 0
    }),

  useSubOrganizations: (params, options) =>
    useQuery({
      ...subOrganizationsQuery.list(params),
      enabled: options?.enabled,
      placeholderData: keepPreviousData
    }),
  useCreateSubOrganization,
  useUpdateSubOrganization,
  useDeleteSubOrganization,
  useJoinSubOrganization,

  useCertManagerLegacyInstances: (orgId) =>
    useQuery({
      queryKey: certManagerInstanceKeys.legacy(orgId),
      queryFn: async () => {
        const { data } = await apiRequest.get<TCertManagerLegacyInstancesResponse>(
          "/api/v1/cert-manager/instance/legacy"
        );
        return data;
      },
      enabled: Boolean(orgId)
    }),
  useSetCertManagerActiveProject,
  useExportCertManagerProject,
  useDeleteCertManagerProject: () => {
    const queryClient = useQueryClient();
    const deleteProject = useDeleteWorkspace();
    return useMutation({
      mutationFn: async ({ projectId }: { projectId: string }) => {
        await deleteProject.mutateAsync({ projectID: projectId });
        await queryClient.invalidateQueries({ queryKey: certManagerInstanceKeys.all });
      }
    });
  },

  useCreateMicrosoftTeamsIntegration,

  useAiConfig: useGetOrgAiConfig,
  useAnthropicConnections: useListOrgAnthropicConnections,
  useAnthropicModels: useListAnthropicModels,
  useUpdateAiConfig: useUpdateOrgAiConfig,

  useMcpConnections: useListMcpConnections,
  useRevokeMcpConnection
};
