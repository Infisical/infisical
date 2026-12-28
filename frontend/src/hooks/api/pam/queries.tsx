import { useCallback, useMemo } from "react";
import { createMongoAbility, MongoAbility, RawRuleOf } from "@casl/ability";
import { unpackRules } from "@casl/ability/extra";
import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import {
  createResourcePermissionQueryHook,
  ResourcePermissionResponse
} from "@app/helpers/resourcePermissions";
import { TAutoApprovalInputDetails } from "@app/hooks/api/approvalPolicies/types";
import { conditionsMatcher } from "@app/hooks/api/roles/permission-matcher";

import {
  PamAccessStatus,
  PamAccessType,
  PamAccountType,
  PamAccountWarning,
  PamApproverType,
  PamHeartbeatStatus,
  PamResourcePermissionActions,
  PamResourcePermissionSub
} from "./enums";
import {
  TPamDeviceVerification,
  PamAccountAccessibilityIssue,
  PamFolderPermissionSet,
  TListAccessiblePamAccountsDTO,
  TListPamAccountTemplatesDTO,
  TPamAccessRequest,
  TPamAccount,
  TPamAccountDependency,
  TPamAccountHeartbeat,
  TPamAccountRotation,
  TPamAccountTemplateDetail,
  TPamAccountTemplateWithCount,
  TPamAccountTypeMetadata,
  TPamApprovalConfig,
  TPamSlackApproverMatches,
  TPamDiscoveredAccount,
  TPamDiscoveryRun,
  TPamDiscoverySource,
  TPamDiscoveryTypeOption,
  TPamFolderWithCount,
  TPamIdentityMember,
  TPamMember,
  TPamMembersData,
  TPamResourceRole,
  TPamRotationCandidateGroup,
  TPamSession,
  TPamStaleAccount
} from "./types";

// Resolves the org's PAM project, creating it on first access (lazy bootstrap on the backend).
export const fetchPamProjectId = async () => {
  const { data } = await apiRequest.get<{ projectId: string }>("/api/v1/pam/project");
  return data.projectId;
};

// For imperative (non-hook) callers; skips the fetch when the id is already cached.
export const resolvePamProjectId = async (cachedPamProjectId?: string | null) =>
  cachedPamProjectId ?? fetchPamProjectId();

export const pamKeys = {
  all: ["pam"] as const,
  account: () => [...pamKeys.all, "account"] as const,
  session: () => [...pamKeys.all, "session"] as const,
  accessibleFolders: () => [...pamKeys.account(), "accessible-folders"] as const,
  listAccessibleAccounts: (params?: TListAccessiblePamAccountsDTO) =>
    [...pamKeys.account(), "accessible", params] as const,
  getAccount: (accountId: string) => [...pamKeys.account(), "get", accountId] as const,
  getSession: (sessionId: string) => [...pamKeys.session(), "get", sessionId] as const,
  listSessions: (
    projectId: string,
    params?: { offset?: number; limit?: number; search?: string; status?: string }
  ) => [...pamKeys.session(), "list", projectId, params] as const,
  folderPermissions: (folderId: string) =>
    [...pamKeys.all, "folder-permissions", folderId] as const,
  allAccountPermissions: () => [...pamKeys.all, "account-permissions"] as const,
  accountPermissions: (accountId: string) =>
    [...pamKeys.allAccountPermissions(), accountId] as const,
  template: () => [...pamKeys.all, "template"] as const,
  listTemplates: (params?: TListPamAccountTemplatesDTO) =>
    [...pamKeys.template(), "list", params] as const,
  getTemplate: (templateId: string) => [...pamKeys.template(), "get", templateId] as const,
  folder: () => [...pamKeys.all, "folder"] as const,
  listFolders: (params?: TListPamFoldersParams) => [...pamKeys.folder(), "list", params] as const,
  listAccounts: (params?: { folderId?: string; templateId?: string; search?: string }) =>
    [...pamKeys.account(), "list", params] as const,
  accountMembers: (accountId: string) => [...pamKeys.all, "account-members", accountId] as const,
  folderMembers: (folderId: string) => [...pamKeys.all, "folder-members", folderId] as const,
  productMembers: () => [...pamKeys.all, "product-members"] as const,
  productGroups: () => [...pamKeys.all, "product-groups"] as const,
  productIdentities: () => [...pamKeys.all, "product-identities"] as const,
  resourceRoles: () => [...pamKeys.all, "resource-roles"] as const,
  accessCapabilities: () => [...pamKeys.all, "access-capabilities"] as const,
  accountTypes: () => [...pamKeys.all, "account-types"] as const,
  discovery: () => [...pamKeys.all, "discovery"] as const,
  discoveryTypes: () => [...pamKeys.discovery(), "types"] as const,
  listDiscoverySources: (params?: { search?: string }) =>
    [...pamKeys.discovery(), "sources", params] as const,
  listDiscoveryRuns: (sourceId: string) => [...pamKeys.discovery(), "runs", sourceId] as const,
  listDiscoveredAccounts: (
    sourceId: string,
    params?: { search?: string; offset?: number; limit?: number }
  ) => [...pamKeys.discovery(), "discovered", sourceId, params] as const,
  listStaleAccounts: (
    sourceId: string,
    params?: { search?: string; offset?: number; limit?: number }
  ) => [...pamKeys.discovery(), "stale", sourceId, params] as const,
  accountRotation: (accountId: string) => [...pamKeys.account(), "rotation", accountId] as const,
  accountHeartbeat: (accountId: string) => [...pamKeys.account(), "heartbeat", accountId] as const,
  accountDependencies: (accountId: string) =>
    [...pamKeys.account(), "dependencies", accountId] as const,
  rotationCandidates: (accountId: string) =>
    [...pamKeys.account(), "rotation-candidates", accountId] as const,
  accessRequest: () => [...pamKeys.all, "access-request"] as const,
  pendingMyApproval: (params?: { folderId?: string }) =>
    [...pamKeys.accessRequest(), "pending-my-approval", params] as const,
  accessRequestCount: () => [...pamKeys.accessRequest(), "count"] as const,
  accountApprovers: (accountId: string, accessType: PamAccessType) =>
    [...pamKeys.accessRequest(), "account-approvers", accountId, accessType] as const,
  listAccessRequests: (params?: {
    folderId?: string;
    status?: string;
    offset?: number;
    limit?: number;
  }) => [...pamKeys.accessRequest(), "list", params] as const,
  approvalConfig: (folderId: string) => [...pamKeys.all, "approval-config", folderId] as const,
  slackApproverMatches: (folderId: string) =>
    [...pamKeys.all, "slack-approver-matches", folderId] as const
};

const fetchFolderPermissions = async (folderId: string) => {
  const { data } = await apiRequest.get<{
    data: ResourcePermissionResponse<PamFolderPermissionSet>;
  }>(`/api/v1/pam/folders/${folderId}/permissions`);
  return data.data;
};

export const usePamFolderPermission = createResourcePermissionQueryHook<PamFolderPermissionSet>({
  queryKey: (folderId) => pamKeys.folderPermissions(folderId),
  fetchFn: fetchFolderPermissions
});

const fetchAccountPermissions = async (accountId: string) => {
  const { data } = await apiRequest.get<{
    data: ResourcePermissionResponse<PamFolderPermissionSet>;
  }>(`/api/v1/pam/accounts/${accountId}/permissions`);
  return data.data;
};

export const usePamAccountPermission = createResourcePermissionQueryHook<PamFolderPermissionSet>({
  queryKey: (accountId) => pamKeys.accountPermissions(accountId),
  fetchFn: fetchAccountPermissions
});

export const usePamFolderActions = (folderId: string, enabled = true) => {
  const { data, isLoading } = usePamFolderPermission(folderId, enabled);
  const can = useCallback(
    (action: PamResourcePermissionActions) =>
      data?.permission.can(action, PamResourcePermissionSub.PamResource) ?? false,
    [data]
  );
  return { can, isLoading };
};

export const usePamAccountActions = (accountId: string, enabled = true) => {
  const { data, isLoading } = usePamAccountPermission(accountId, enabled);
  const can = useCallback(
    (action: PamResourcePermissionActions) =>
      data?.permission.can(action, PamResourcePermissionSub.PamResource) ?? false,
    [data]
  );
  return { can, isLoading };
};

// Builds a `can` checker from packed permission rules already embedded in a list item, so list rows
// don't each fire a per-account /permissions request (see useListPamAccounts).
export const buildPamAccountCan = (
  permissions?: ResourcePermissionResponse<PamFolderPermissionSet>["permissions"]
) => {
  const rules = unpackRules<RawRuleOf<MongoAbility<PamFolderPermissionSet>>>(permissions ?? []);
  const permission = createMongoAbility<PamFolderPermissionSet>(rules, { conditionsMatcher });
  return (action: PamResourcePermissionActions) =>
    permission.can(action, PamResourcePermissionSub.PamResource);
};

export const usePamAccountActionsFromPermissions = (
  permissions?: ResourcePermissionResponse<PamFolderPermissionSet>["permissions"]
) => {
  const can = useMemo(() => buildPamAccountCan(permissions), [permissions]);
  return { can };
};

// Accessible Folders (user-facing)
export type TAccessiblePamFolder = {
  id: string;
  name: string;
  accountCount: number;
};

type TListPamAccountsParams = {
  folderId?: string;
  templateId?: string;
  accountType?: string;
  search?: string;
  filterByAction?: PamResourcePermissionActions;
};

export type TPamAccountListItem = {
  id: string;
  name: string;
  description: string | null;
  folderId: string;
  templateId: string;
  folderName: string | null;
  templateName: string;
  accountType: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  recordingConnectionId: string | null;
  isAccessible: boolean;
  accessibilityIssues: PamAccountAccessibilityIssue[];
  // the latest discovery scan didn't find it. Informational only, nothing about the account is blocked.
  isStale: boolean;
  warnings: PamAccountWarning[];
  heartbeatStatus?: PamHeartbeatStatus | null;
  heartbeatEnabled?: boolean;
  requiresApproval: boolean;
  supportsCredentialReveal: boolean;
  requireReason: boolean;
  maxAccessDurationSeconds: number | null;
  requireDevicePosture?: boolean;
  accessStatus: PamAccessStatus;
  grantExpiresAt: string | null;
  pendingRequestId: string | null;
  canBreakGlass: boolean;
  credentialAccessStatus: PamAccessStatus;
  credentialPendingRequestId: string | null;
  permissions: ResourcePermissionResponse<PamFolderPermissionSet>["permissions"];
  createdAt: string;
  updatedAt: string;
};

export const useListPamAccounts = (
  params?: TListPamAccountsParams,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: pamKeys.listAccounts(params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ accounts: TPamAccountListItem[] }>(
        "/api/v1/pam/accounts",
        { params }
      );
      return data.accounts;
    },
    enabled: options?.enabled ?? true,
    placeholderData: (prev) => prev,
    // Grants and pending requests change state on their own (expiry, approval by another user), so
    // poll while any are on screen so rows don't stay stuck as pending or still show Launch until a
    // manual refresh; a fully static list costs nothing. Mirrors useListAccessiblePamAccounts.
    refetchInterval: (query) => {
      const hasLiveAccessState = query.state.data?.some((a) =>
        [a.accessStatus, a.credentialAccessStatus].some(
          (status) => status === PamAccessStatus.Granted || status === PamAccessStatus.Pending
        )
      );
      return hasLiveAccessState ? 60_000 : false;
    }
  });
};

type TListPamFoldersParams = {
  search?: string;
  filterByAction?: string;
  // Org admins only: also return folders they hold no membership on, so they can join one as admin.
  includeNonMemberFolders?: boolean;
};

export const useListPamFolders = (
  params?: TListPamFoldersParams,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: pamKeys.listFolders(params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ folders: TPamFolderWithCount[] }>(
        "/api/v1/pam/folders",
        { params }
      );
      return data.folders;
    },
    enabled: options?.enabled ?? true
  });
};

export const useListPamAccountTemplates = (params?: TListPamAccountTemplatesDTO) => {
  return useQuery({
    queryKey: pamKeys.listTemplates(params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ templates: TPamAccountTemplateWithCount[] }>(
        "/api/v1/pam/account-templates",
        { params }
      );
      return data.templates;
    }
  });
};

export const useGetPamAccountTemplate = (templateId?: string) => {
  return useQuery({
    queryKey: pamKeys.getTemplate(templateId || ""),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ template: TPamAccountTemplateDetail }>(
        `/api/v1/pam/account-templates/${templateId}`
      );
      return data.template;
    },
    enabled: !!templateId
  });
};

export const useGetPamAccountById = (
  accountId?: string,
  options?: Omit<
    UseQueryOptions<TPamAccount, unknown, TPamAccount, ReturnType<typeof pamKeys.getAccount>>,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: pamKeys.getAccount(accountId || ""),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ account: TPamAccount }>(
        `/api/v1/pam/accounts/${accountId}`
      );

      return data.account;
    },
    enabled: !!accountId && (options?.enabled ?? true),
    ...options
  });
};

export const useGetPamAccountHeartbeat = (accountId?: string, options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: pamKeys.accountHeartbeat(accountId || ""),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ heartbeat: TPamAccountHeartbeat }>(
        `/api/v1/pam/accounts/${accountId}/health`
      );
      return data.heartbeat;
    },
    enabled: !!accountId && (options?.enabled ?? true)
  });
};

export const useGetPamAccountRotation = (accountId?: string, options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: pamKeys.accountRotation(accountId || ""),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ rotation: TPamAccountRotation }>(
        `/api/v1/pam/accounts/${accountId}/rotation`
      );
      return data.rotation;
    },
    enabled: !!accountId && (options?.enabled ?? true)
  });
};

export const useGetPamRotationCandidates = (
  accountId?: string,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: pamKeys.rotationCandidates(accountId || ""),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ candidates: TPamRotationCandidateGroup[] }>(
        `/api/v1/pam/accounts/${accountId}/rotation/rotation-account-candidates`
      );
      return data.candidates;
    },
    enabled: !!accountId && (options?.enabled ?? true)
  });
};

// Sessions
export const useGetPamSessionById = (
  sessionId: string,
  options?: Omit<
    UseQueryOptions<TPamSession, unknown, TPamSession, ReturnType<typeof pamKeys.getSession>>,
    "queryKey" | "queryFn" | "enabled"
  >
) => {
  return useQuery({
    queryKey: pamKeys.getSession(sessionId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ session: TPamSession }>(
        `/api/v1/pam/sessions/${sessionId}`
      );

      return data.session;
    },
    enabled: !!sessionId,
    ...options
  });
};

type TListPamSessionsResponse = {
  sessions: TPamSession[];
  totalCount: number;
};

export const useListPamSessions = (
  projectId: string,
  params?: { offset?: number; limit?: number; search?: string; status?: string }
) => {
  return useQuery({
    queryKey: pamKeys.listSessions(projectId, params),
    queryFn: async () => {
      const { data } = await apiRequest.get<TListPamSessionsResponse>("/api/v1/pam/sessions", {
        params
      });

      return data;
    },
    refetchInterval: 30_000,
    placeholderData: (prev) => prev
  });
};

export const useListAccountMembers = (accountId: string) => {
  return useQuery({
    queryKey: pamKeys.accountMembers(accountId),
    queryFn: async (): Promise<TPamMembersData> => {
      const [usersRes, groupsRes, identitiesRes] = await Promise.all([
        apiRequest.get<{ members: TPamMember[] }>(`/api/v1/pam/accounts/${accountId}/users`),
        apiRequest.get<{ members: TPamMember[] }>(`/api/v1/pam/accounts/${accountId}/groups`),
        apiRequest.get<{ members: TPamMember[] }>(`/api/v1/pam/accounts/${accountId}/identities`)
      ]);
      return {
        users: usersRes.data.members,
        groups: groupsRes.data.members,
        identities: identitiesRes.data.members
      };
    },
    enabled: !!accountId
  });
};

export const useListFolderMembers = (folderId: string) => {
  return useQuery({
    queryKey: pamKeys.folderMembers(folderId),
    queryFn: async (): Promise<TPamMembersData> => {
      const [usersRes, groupsRes, identitiesRes] = await Promise.all([
        apiRequest.get<{ members: TPamMember[] }>(`/api/v1/pam/folders/${folderId}/users`),
        apiRequest.get<{ members: TPamMember[] }>(`/api/v1/pam/folders/${folderId}/groups`),
        apiRequest.get<{ members: TPamMember[] }>(`/api/v1/pam/folders/${folderId}/identities`)
      ]);
      return {
        users: usersRes.data.members,
        groups: groupsRes.data.members,
        identities: identitiesRes.data.members
      };
    },
    enabled: !!folderId
  });
};

export const useListPamProductMembers = () => {
  return useQuery({
    queryKey: pamKeys.productMembers(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ members: TPamMember[] }>(
        "/api/v1/pam/memberships/users"
      );
      return data.members;
    }
  });
};

export const useListPamProductGroups = () => {
  return useQuery({
    queryKey: pamKeys.productGroups(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ members: TPamMember[] }>(
        "/api/v1/pam/memberships/groups"
      );
      return data.members;
    }
  });
};

export const useListPamProductIdentities = () => {
  return useQuery({
    queryKey: pamKeys.productIdentities(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ members: TPamIdentityMember[] }>(
        "/api/v1/pam/memberships/identities"
      );
      return data.members;
    }
  });
};

export const useListPamResourceRoles = () => {
  return useQuery({
    queryKey: pamKeys.resourceRoles(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ roles: TPamResourceRole[] }>("/api/v1/pam/roles");
      return data.roles;
    },
    staleTime: Infinity
  });
};

export const useListPamAccountTypes = () => {
  return useQuery({
    queryKey: pamKeys.accountTypes(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ accountTypes: TPamAccountTypeMetadata[] }>(
        "/api/v1/pam/accounts/types"
      );
      return data.accountTypes;
    },
    staleTime: Infinity
  });
};

// Account type metadata keyed by type for synchronous lookups
export const usePamAccountTypeMap = () => {
  const { data: accountTypes = [], ...rest } = useListPamAccountTypes();
  const map = useMemo(
    () => Object.fromEntries(accountTypes.map((meta) => [meta.type, meta])),
    [accountTypes]
  ) as Partial<Record<PamAccountType, TPamAccountTypeMetadata>>;

  return { map, ...rest };
};

export const useGetPamAccessCapabilities = () => {
  return useQuery({
    queryKey: pamKeys.accessCapabilities(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        isProductAdmin: boolean;
        isResourceAdmin: boolean;
        canViewSessions: boolean;
        canViewAuditLogs: boolean;
      }>("/api/v1/pam/memberships/capabilities");
      return data;
    }
  });
};

export const useListPamDiscoveryTypes = () => {
  return useQuery({
    queryKey: pamKeys.discoveryTypes(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ discoveryTypes: TPamDiscoveryTypeOption[] }>(
        "/api/v1/pam/discovery-sources/types"
      );
      return data.discoveryTypes;
    },
    staleTime: Infinity
  });
};

export const useListPamDiscoverySources = (params?: { search?: string }) => {
  return useQuery({
    queryKey: pamKeys.listDiscoverySources(params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ sources: TPamDiscoverySource[] }>(
        "/api/v1/pam/discovery-sources",
        { params }
      );
      return data.sources;
    },
    placeholderData: (prev) => prev,
    refetchInterval: (query) =>
      query.state.data?.some((source) => source.lastRunStatus === "running") ? 5000 : false
  });
};

export const useListPamDiscoveryRuns = (
  sourceId: string,
  options?: { refetchInterval?: number }
) => {
  return useQuery({
    queryKey: pamKeys.listDiscoveryRuns(sourceId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ runs: TPamDiscoveryRun[] }>(
        `/api/v1/pam/discovery-sources/${sourceId}/runs`
      );
      return data.runs;
    },
    enabled: Boolean(sourceId),
    refetchInterval: options?.refetchInterval
  });
};

export const useListPamDiscoveredAccounts = (
  sourceId: string,
  params?: { search?: string; offset?: number; limit?: number }
) => {
  return useQuery({
    queryKey: pamKeys.listDiscoveredAccounts(sourceId, params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        discoveredAccounts: TPamDiscoveredAccount[];
        totalCount: number;
      }>(`/api/v1/pam/discovery-sources/${sourceId}/discovered-accounts`, { params });
      return data;
    },
    enabled: Boolean(sourceId),
    placeholderData: (prev) => prev
  });
};

export const useListPamStaleAccounts = (
  sourceId: string,
  params?: { search?: string; offset?: number; limit?: number }
) => {
  return useQuery({
    queryKey: pamKeys.listStaleAccounts(sourceId, params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        accounts: TPamStaleAccount[];
        totalCount: number;
      }>(`/api/v1/pam/discovery-sources/${sourceId}/stale-accounts`, { params });
      return data;
    },
    enabled: Boolean(sourceId),
    placeholderData: (prev) => prev
  });
};

export const useListPamAccountDependencies = (accountId: string) => {
  return useQuery({
    queryKey: pamKeys.accountDependencies(accountId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ dependencies: TPamAccountDependency[] }>(
        `/api/v1/pam/accounts/${accountId}/dependencies`
      );
      return data.dependencies;
    },
    enabled: Boolean(accountId)
  });
};

// Access Requests / Approvals

export type TPamApprovalWorkflowStep = {
  requiredApprovals: number;
  approvers: { type: PamApproverType; name: string; memberCount?: number }[];
};

export const useGetPamAccountApprovers = (
  accountId?: string,
  accessType: PamAccessType = PamAccessType.Session
) => {
  return useQuery({
    queryKey: pamKeys.accountApprovers(accountId ?? "", accessType),
    enabled: Boolean(accountId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        steps: TPamApprovalWorkflowStep[];
        autoApprovalInputs: TAutoApprovalInputDetails[];
        autoApprovalOnly: boolean;
      }>(`/api/v1/pam/access-requests/accounts/${accountId}/approvers`, { params: { accessType } });
      return data;
    }
  });
};

export const useListPamPendingMyApproval = (params?: { folderId?: string }) => {
  return useQuery({
    queryKey: pamKeys.pendingMyApproval(params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ requests: TPamAccessRequest[] }>(
        "/api/v1/pam/access-requests/pending-my-approval",
        { params }
      );
      return data.requests;
    },
    refetchInterval: 30_000
  });
};

export const useGetPamAccessRequestCount = () => {
  return useQuery({
    queryKey: pamKeys.accessRequestCount(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ pendingCount: number; isApprover: boolean }>(
        "/api/v1/pam/access-requests/pending-my-approval/count"
      );
      return data;
    },
    refetchInterval: 30_000
  });
};

export const useListPamAccessRequests = (params?: {
  folderId?: string;
  status?: string;
  offset?: number;
  limit?: number;
}) => {
  return useQuery({
    queryKey: pamKeys.listAccessRequests(params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ requests: TPamAccessRequest[]; totalCount: number }>(
        "/api/v1/pam/access-requests",
        { params }
      );
      return data;
    },
    placeholderData: (prev) => prev
  });
};

export const useGetPamSlackApproverMatches = ({
  folderId,
  workflowIntegrationId,
  approvers
}: {
  folderId: string;
  workflowIntegrationId?: string | null;
  approvers: { type: PamApproverType; id: string }[];
}) => {
  const approverKey = approvers.map((approver) => `${approver.type}:${approver.id}`).join(",");
  return useQuery({
    queryKey: [...pamKeys.slackApproverMatches(folderId), workflowIntegrationId, approverKey],
    queryFn: async () => {
      const { data } = await apiRequest.get<TPamSlackApproverMatches>(
        `/api/v1/pam/folders/${folderId}/approval-configuration/slack-matches`,
        { params: { workflowIntegrationId, approvers: approverKey } }
      );
      return data;
    },
    enabled: Boolean(folderId && workflowIntegrationId),
    placeholderData: (prev) => prev,
    staleTime: 5 * 60 * 1000
  });
};

export const useGetPamApprovalConfig = (folderId: string, enabled = true) => {
  return useQuery({
    queryKey: pamKeys.approvalConfig(folderId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TPamApprovalConfig>(
        `/api/v1/pam/folders/${folderId}/approval-configuration`
      );
      return data;
    },
    enabled: !!folderId && enabled
  });
};

export const fetchPamDeviceVerification = async (verificationId: string) => {
  const { data } = await apiRequest.get<{ verification: TPamDeviceVerification }>(
    `/api/v1/pam/device-verifications/${verificationId}`
  );
  return data.verification;
};
