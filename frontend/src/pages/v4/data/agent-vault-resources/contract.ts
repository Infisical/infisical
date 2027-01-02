import type {
  useAddAgentVaultAccessBundleService,
  useAddAgentVaultAccessBundleSkill,
  useAddAgentVaultGrants,
  useConnectAgentVaultPersonalOauth,
  useCreateAgentVaultOauthAuthorization,
  useCreateAgentVaultAccessBundle,
  useCreateAgentVaultHook,
  useCreateAgentVaultMcpGateway,
  useCreateAgentVaultProxy,
  useCreateAgentVaultService,
  useCreateAgentVaultSkill,
  useCreateAgentVaultVariable,
  useDeleteAgentVaultAccessBundle,
  useDeleteAgentVaultHook,
  useDeleteAgentVaultMcpGateway,
  useDeleteAgentVaultPersonalValues,
  useDeleteAgentVaultProxy,
  useDeleteAgentVaultService,
  useDeleteAgentVaultSkill,
  useDeleteAgentVaultVariable,
  useListAgentVaultMcpTools,
  useRemoveAgentVaultAccessBundleService,
  useRemoveAgentVaultAccessBundleSkill,
  useRestoreAgentVaultSkillVersion,
  useRevealAgentVaultVariableValue,
  useRevokeAgentVaultGrants,
  useRevokeAgentVaultMcpGatewayAccess,
  useRevokeAgentVaultProxyAccess,
  useRotateAgentVaultMcpGatewayToken,
  useRotateAgentVaultProxyToken,
  useSetAgentVaultPersonalValues,
  useUpdateAgentVaultAccessBundle,
  useUpdateAgentVaultHook,
  useUpdateAgentVaultMcpGateway,
  useUpdateAgentVaultProxy,
  useUpdateAgentVaultService,
  useUpdateAgentVaultSkill,
  useUpdateAgentVaultVariable
} from "@app/hooks/api/agentVault/mutations";
import type {
  useAgentVaultVariableKeyStatus,
  useGetAgentVaultAccessBundle,
  useGetAgentVaultGitHubInstallation,
  useGetAgentVaultHook,
  useGetAgentVaultOauthAuthorization,
  useGetAgentVaultService,
  useGetAgentVaultSkill,
  useGetAgentVaultSkillVersion,
  useListAgentVaultAccessBundles,
  useListAgentVaultHooks,
  useListAgentVaultAccessBundleSkills,
  useListAllAgentVaultServices,
  useListAllAgentVaultServicesRequiringSetup,
  useListAgentVaultMcpGateways,
  useListAgentVaultProxies,
  useListAgentVaultServices,
  useListAgentVaultSkills,
  useListAgentVaultSkillVersions,
  useListAgentVaultGrantMembers,
  useListAgentVaultVariables,
  useListAvailableAgentVaultGrantMembers
} from "@app/hooks/api/agentVault/queries";
import type {
  TAgentVaultProxyCa,
  TAgentVaultSkillVersionWithFiles
} from "@app/hooks/api/agentVault/types";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";

import type { V4Mutation, V4QueryResult } from "../contract";

type QueryHook = (...args: never[]) => { data: unknown };
type MutationHook = (...args: never[]) => {
  mutateAsync: (...args: never[]) => unknown;
};

type QueryOf<H extends QueryHook> = (...args: Parameters<H>) => V4QueryResult<
  NonNullable<ReturnType<H>["data"]>
> & {
  isFetching?: boolean;
  isPlaceholderData?: boolean;
  refetch?: () => unknown;
};

type ProjectMutationOf<H extends MutationHook> = (
  ...args: Parameters<H>
) => ReturnType<
  V4Mutation<
    Parameters<ReturnType<H>["mutateAsync"]>[0],
    Awaited<ReturnType<ReturnType<H>["mutateAsync"]>>
  >
>;

export type AgentVaultResourcesAdapter = {
  useAccessBundles: QueryOf<typeof useListAgentVaultAccessBundles>;
  useAccessBundle: QueryOf<typeof useGetAgentVaultAccessBundle>;
  useCreateAccessBundle: ProjectMutationOf<typeof useCreateAgentVaultAccessBundle>;
  useUpdateAccessBundle: ProjectMutationOf<typeof useUpdateAgentVaultAccessBundle>;
  useDeleteAccessBundle: ProjectMutationOf<typeof useDeleteAgentVaultAccessBundle>;
  // The grants of an access bundle, or of a service or skill on its own.
  useGrantMembers: QueryOf<typeof useListAgentVaultGrantMembers>;
  useAvailableGrantMembers: QueryOf<typeof useListAvailableAgentVaultGrantMembers>;
  useAddGrants: ProjectMutationOf<typeof useAddAgentVaultGrants>;
  useRevokeGrants: ProjectMutationOf<typeof useRevokeAgentVaultGrants>;

  useGitHubConnections: (projectId: string) => V4QueryResult<TAvailableAppConnection[]>;
  useGitHubInstallation: QueryOf<typeof useGetAgentVaultGitHubInstallation>;
  useServices: QueryOf<typeof useListAgentVaultServices>;
  useService: QueryOf<typeof useGetAgentVaultService>;
  useHooks: QueryOf<typeof useListAgentVaultHooks>;
  useHook: QueryOf<typeof useGetAgentVaultHook>;
  useCreateHook: ProjectMutationOf<typeof useCreateAgentVaultHook>;
  useUpdateHook: ProjectMutationOf<typeof useUpdateAgentVaultHook>;
  useDeleteHook: ProjectMutationOf<typeof useDeleteAgentVaultHook>;
  useAllServices: QueryOf<typeof useListAllAgentVaultServices>;
  useAllServicesRequiringSetup: QueryOf<typeof useListAllAgentVaultServicesRequiringSetup>;
  useCreateService: ProjectMutationOf<typeof useCreateAgentVaultService>;
  useUpdateService: ProjectMutationOf<typeof useUpdateAgentVaultService>;
  useDeleteService: ProjectMutationOf<typeof useDeleteAgentVaultService>;
  useAddAccessBundleServices: ProjectMutationOf<typeof useAddAgentVaultAccessBundleService>;
  useRemoveAccessBundleService: ProjectMutationOf<typeof useRemoveAgentVaultAccessBundleService>;
  useListMcpTools: ProjectMutationOf<typeof useListAgentVaultMcpTools>;
  useSetPersonalValues: ProjectMutationOf<typeof useSetAgentVaultPersonalValues>;
  useDeletePersonalValues: ProjectMutationOf<typeof useDeleteAgentVaultPersonalValues>;
  useConnectPersonalOauth: ProjectMutationOf<typeof useConnectAgentVaultPersonalOauth>;
  useCreateOauthAuthorization: ProjectMutationOf<typeof useCreateAgentVaultOauthAuthorization>;
  useOauthAuthorization: (
    authorizationId: string
  ) => V4QueryResult<NonNullable<ReturnType<typeof useGetAgentVaultOauthAuthorization>["data"]>>;

  useVariables: QueryOf<typeof useListAgentVaultVariables>;
  useVariableKeyStatus: typeof useAgentVaultVariableKeyStatus;
  useCreateVariable: ProjectMutationOf<typeof useCreateAgentVaultVariable>;
  useUpdateVariable: ProjectMutationOf<typeof useUpdateAgentVaultVariable>;
  useDeleteVariable: ProjectMutationOf<typeof useDeleteAgentVaultVariable>;
  useRevealVariableValue: ProjectMutationOf<typeof useRevealAgentVaultVariableValue>;

  useSkills: QueryOf<typeof useListAgentVaultSkills>;
  useSkill: QueryOf<typeof useGetAgentVaultSkill>;
  useSkillVersions: QueryOf<typeof useListAgentVaultSkillVersions>;
  useSkillVersion: QueryOf<typeof useGetAgentVaultSkillVersion>;
  useFetchSkillVersion: (
    projectId: string
  ) => ReturnType<
    V4Mutation<{ skillId: string; version: number }, TAgentVaultSkillVersionWithFiles>
  >;
  useAccessBundleSkills: QueryOf<typeof useListAgentVaultAccessBundleSkills>;
  useCreateSkill: ProjectMutationOf<typeof useCreateAgentVaultSkill>;
  useUpdateSkill: ProjectMutationOf<typeof useUpdateAgentVaultSkill>;
  useRestoreSkillVersion: ProjectMutationOf<typeof useRestoreAgentVaultSkillVersion>;
  useDeleteSkill: ProjectMutationOf<typeof useDeleteAgentVaultSkill>;
  useAddAccessBundleSkills: ProjectMutationOf<typeof useAddAgentVaultAccessBundleSkill>;
  useRemoveAccessBundleSkill: ProjectMutationOf<typeof useRemoveAgentVaultAccessBundleSkill>;

  useProxies: QueryOf<typeof useListAgentVaultProxies>;
  useCreateProxy: ProjectMutationOf<typeof useCreateAgentVaultProxy>;
  useUpdateProxy: ProjectMutationOf<typeof useUpdateAgentVaultProxy>;
  useDeleteProxy: ProjectMutationOf<typeof useDeleteAgentVaultProxy>;
  useRotateProxyToken: ProjectMutationOf<typeof useRotateAgentVaultProxyToken>;
  useRevokeProxyAccess: ProjectMutationOf<typeof useRevokeAgentVaultProxyAccess>;
  useProxyCa: V4Mutation<string, TAgentVaultProxyCa>;

  useMcpGateways: QueryOf<typeof useListAgentVaultMcpGateways>;
  useCreateMcpGateway: ProjectMutationOf<typeof useCreateAgentVaultMcpGateway>;
  useUpdateMcpGateway: ProjectMutationOf<typeof useUpdateAgentVaultMcpGateway>;
  useDeleteMcpGateway: ProjectMutationOf<typeof useDeleteAgentVaultMcpGateway>;
  useRotateMcpGatewayToken: ProjectMutationOf<typeof useRotateAgentVaultMcpGatewayToken>;
  useRevokeMcpGatewayAccess: ProjectMutationOf<typeof useRevokeAgentVaultMcpGatewayAccess>;
};
