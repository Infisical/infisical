import { isAxiosError } from "axios";

import type { AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultProxyList,
  TAgentVaultSessionList,
  useListAgentVaultAccessBundles
} from "@app/hooks/api/agentVault/queries";
import type {
  TAddAgentVaultMembersDTO,
  TAddAgentVaultProductMembersDTO,
  TAgentVaultDecryptedSessionLogPage,
  TAgentVaultDelegationDetail,
  TAgentVaultMintedSession,
  TAgentVaultSessionLogHistoryPage,
  TAgentVaultSessionLogTailPage,
  TAgentVaultMcpAuthorizationRequest,
  TAgentVaultOauthAuthorization,
  TAgentVaultSession,
  TCompleteAgentVaultOauthAuthorizationDTO,
  TCreateAgentVaultMcpAuthorizationDTO,
  TDenyAgentVaultMcpAuthorizationDTO,
  TGetAgentVaultMcpAuthorizationRequestDTO,
  TCreateAgentVaultSessionDTO,
  TListAgentVaultProxiesDTO,
  TUpdateAgentVaultSessionDTO,
  TAgentVaultProductMember,
  TChangeAgentVaultDelegationSubjectsDTO,
  TSetAgentVaultDelegationDTO,
  TAgentVaultActorIdsDTO,
  TAgentVaultActorRef,
  TAgentVaultMemberWriteResult,
  TAgentVaultProductActor,
  TAgentVaultProductMemberOf,
  TAgentVaultWrittenMember,
  TListAgentVaultAccessBundlesDTO,
  TListAgentVaultMembersDTO,
  TListAgentVaultSessionsDTO,
  TUpdateAgentVaultMemberRolesDTO
} from "@app/hooks/api/agentVault/types";
import type { IdentityUniversalAuth } from "@app/hooks/api/identities/types";

import type { V4Mutation, V4QueryResult } from "../contract";

export type TAgentVaultAccessBundleList = NonNullable<
  ReturnType<typeof useListAgentVaultAccessBundles>["data"]
>;

export const isNoUniversalAuthError = (error: unknown) =>
  isAxiosError<{ message?: string }>(error) &&
  (error.response?.status === 404 || error.response?.status === 400) &&
  /universal auth/i.test(error.response?.data?.message ?? "");

export type TAgentVaultMemberList<T extends AgentVaultMemberType> = {
  members: TAgentVaultProductMemberOf<T>[];
  totalCount: number;
};

export type TAgentVaultAvailableList<T extends AgentVaultMemberType> = {
  actors: Extract<TAgentVaultProductActor, { type: T }>[];
  totalCount: number;
};

export type TAgentVaultSessionLogs = {
  history: {
    data:
      | { pages: TAgentVaultDecryptedSessionLogPage<TAgentVaultSessionLogHistoryPage>[] }
      | undefined;
    error: unknown;
    isPending: boolean;
    isPlaceholderData: boolean;
    isError: boolean;
    isFetching: boolean;
    isRefetching: boolean;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    refetch: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
    fetchNextPage: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
  };
  live: { isError: boolean; isFetching: boolean; refetch: () => Promise<unknown> };
  arrived: TAgentVaultDecryptedSessionLogPage<TAgentVaultSessionLogTailPage> | undefined;
  isLiveGapUnfilled: boolean;
};

export type TAgentVaultCreatedIdentity = { id: string; name: string; authAttachFailed: boolean };

export type AgentVaultAdapter = {
  useSessions: (
    orgId: string,
    projectId: string,
    params: TListAgentVaultSessionsDTO,
    options?: {
      enabled?: boolean;
      pollUntil?: (data: TAgentVaultSessionList) => boolean;
      /** How often to poll, in milliseconds. Defaults to 30 seconds. */
      pollEvery?: number;
      /** Fetches on mount even when a recent list is cached. */
      fresh?: boolean;
    }
  ) => V4QueryResult<TAgentVaultSessionList> & {
    /** False while data can still be a list cached before this mounted. */
    isFetchedAfterMount: boolean;
  };
  /** Reloads every session list of the project, for a session something outside this page created. */
  useRefreshSessions: (orgId: string, projectId: string) => () => Promise<unknown>;
  useSession: (
    orgId: string,
    projectId: string,
    sessionId: string | undefined
  ) => V4QueryResult<TAgentVaultSession>;
  useCreateSession: (
    orgId: string,
    projectId: string
  ) => ReturnType<V4Mutation<TCreateAgentVaultSessionDTO, TAgentVaultMintedSession>>;
  useUpdateSession: (
    orgId: string,
    projectId: string
  ) => ReturnType<V4Mutation<TUpdateAgentVaultSessionDTO, TAgentVaultSession>>;
  useRevokeSession: (
    orgId: string,
    projectId: string
  ) => ReturnType<V4Mutation<string, { id: string; revokedAt: string | null }>>;
  useSessionLogs: (
    orgId: string,
    projectId: string,
    sessionId: string,
    options: { isLive: boolean; from?: Date; to?: Date }
  ) => TAgentVaultSessionLogs;
  useAssignableIdentities: (
    projectId: string,
    enabled: boolean
  ) => V4QueryResult<{ id: string; name: string }[]>;
  useCreateManagedIdentity: (
    projectId: string
  ) => ReturnType<V4Mutation<{ name: string; role: string }, TAgentVaultCreatedIdentity>>;
  useProxies: (
    orgId: string,
    projectId: string,
    params: TListAgentVaultProxiesDTO,
    options?: {
      enabled?: boolean;
      refetchOnWindowFocus?: "always";
      pollUntil?: (data: TAgentVaultProxyList) => boolean;
    }
  ) => V4QueryResult<TAgentVaultProxyList>;
  useAccessBundles: (
    orgId: string,
    projectId: string,
    params: TListAgentVaultAccessBundlesDTO,
    options?: { enabled?: boolean }
  ) => V4QueryResult<TAgentVaultAccessBundleList> & { isFetching?: boolean };
  useIsAccessBundleMember: (
    orgId: string,
    projectId: string,
    accessBundleId: string,
    actor: { type: AgentVaultMemberType; id: string; name: string } | null
  ) => V4QueryResult<boolean>;
  useGrantAccessBundle: (
    orgId: string,
    projectId: string
  ) => ReturnType<V4Mutation<TAddAgentVaultMembersDTO>>;
  useIdentityUniversalAuth: (identityId: string) => V4QueryResult<IdentityUniversalAuth>;
  useMembers: <T extends AgentVaultMemberType>(
    projectId: string,
    params: TListAgentVaultMembersDTO & { actorType: T },
    enabled?: boolean
  ) => V4QueryResult<TAgentVaultMemberList<T>>;
  useAvailableMembers: <T extends AgentVaultMemberType>(
    projectId: string,
    params: TListAgentVaultMembersDTO & { actorType: T },
    enabled?: boolean
  ) => V4QueryResult<TAgentVaultAvailableList<T>> & { isFetching: boolean };
  useAddMembers: (
    projectId: string
  ) => ReturnType<
    V4Mutation<
      TAddAgentVaultProductMembersDTO,
      TAgentVaultMemberWriteResult<
        TAgentVaultWrittenMember,
        TAgentVaultActorRef & { identifier: string }
      >
    >
  >;
  useUpdateMemberRoles: (
    projectId: string
  ) => ReturnType<
    V4Mutation<
      TUpdateAgentVaultMemberRolesDTO,
      TAgentVaultMemberWriteResult<TAgentVaultWrittenMember>
    >
  >;
  useRevokeMembers: (
    projectId: string
  ) => ReturnType<
    V4Mutation<TAgentVaultActorIdsDTO, TAgentVaultMemberWriteResult<TAgentVaultActorRef>>
  >;
  useDeleteManagedIdentity: (projectId: string) => ReturnType<V4Mutation<{ identityId: string }>>;
  useDelegation: (
    projectId: string,
    machineIdentityId: string,
    enabled?: boolean
  ) => V4QueryResult<TAgentVaultDelegationDetail | null> & {
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  };
  useAvailableDelegationSubjects: (
    projectId: string,
    machineIdentityId: string,
    params: TListAgentVaultMembersDTO,
    enabled?: boolean
  ) => V4QueryResult<{ members: TAgentVaultProductMember[]; totalCount: number }> & {
    isPlaceholderData: boolean;
    isFetching: boolean;
  };
  useSetDelegation: (
    projectId: string
  ) => ReturnType<V4Mutation<TSetAgentVaultDelegationDTO, TAgentVaultDelegationDetail>>;
  useDeleteDelegation: (projectId: string) => ReturnType<V4Mutation<{ machineIdentityId: string }>>;
  useAddDelegationSubjects: (
    projectId: string
  ) => ReturnType<V4Mutation<TChangeAgentVaultDelegationSubjectsDTO, TAgentVaultDelegationDetail>>;
  useRemoveDelegationSubjects: (
    projectId: string
  ) => ReturnType<
    V4Mutation<TChangeAgentVaultDelegationSubjectsDTO, TAgentVaultDelegationDetail | null>
  >;
  useCompleteOauthAuthorization: V4Mutation<
    TCompleteAgentVaultOauthAuthorizationDTO,
    TAgentVaultOauthAuthorization
  >;
  /** What the MCP gateway's approval page shows. Keyed by the org the session is signed in to, which decides the answer. */
  useMcpAuthorizationRequest: (
    orgId: string,
    params: TGetAgentVaultMcpAuthorizationRequestDTO | null
  ) => V4QueryResult<TAgentVaultMcpAuthorizationRequest> & {
    refetch: () => Promise<{ data?: TAgentVaultMcpAuthorizationRequest }>;
  };
  useCreateMcpAuthorization: V4Mutation<
    TCreateAgentVaultMcpAuthorizationDTO,
    { callbackUrl: string }
  >;
  useDenyMcpAuthorization: V4Mutation<TDenyAgentVaultMcpAuthorizationDTO, { callbackUrl: string }>;
};
