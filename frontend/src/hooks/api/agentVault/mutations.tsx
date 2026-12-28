import { useMutation, useQueryClient } from "@tanstack/react-query";
import axios from "axios";

import { apiRequest } from "@app/config/request";
import { useOrganization } from "@app/context";

import { ApiErrorTypes } from "../types";
import { AgentVaultGrantTargetType, AgentVaultSessionErrorCode } from "./enums";
import { agentVaultGrantMembersPath, agentVaultKeys } from "./queries";
import {
  TAddAgentVaultMembersDTO,
  TAddAgentVaultProductMembersDTO,
  TAgentVaultAccessBundle,
  TAgentVaultActorIdsDTO,
  TAgentVaultActorRef,
  TAgentVaultBundleSkill,
  TAgentVaultDelegation,
  TAgentVaultDelegationDetail,
  TAgentVaultGrantedMember,
  TAgentVaultGrantTarget,
  TAgentVaultMcpTool,
  TAgentVaultMemberWriteResult,
  TAgentVaultMintedSession,
  TAgentVaultOauthAuthorization,
  TAgentVaultPersonalValues,
  TAgentVaultMcpGateway,
  TAgentVaultMcpGatewayWithToken,
  TAgentVaultProxy,
  TAgentVaultProxyWithToken,
  TAgentVaultProjectService,
  TAgentVaultSession,
  TAgentVaultSessionLogSettingsState,
  TAgentVaultHook,
  TAgentVaultSkillSummary,
  TAgentVaultSkillVersion,
  TAgentVaultSkippedBundleItem,
  TAgentVaultVariable,
  TAgentVaultWrittenMember,
  TChangeAgentVaultDelegationSubjectsDTO,
  TAddAgentVaultGrantsDTO,
  TChangeAgentVaultGrantsDTO,
  TCompleteAgentVaultOauthAuthorizationDTO,
  TConnectAgentVaultPersonalOauthDTO,
  TCreateAgentVaultAccessBundleDTO,
  TCreateAgentVaultOauthAuthorizationDTO,
  TCreateAgentVaultOauthAuthorizationResponse,
  TCreateAgentVaultMcpAuthorizationDTO,
  TCreateAgentVaultMcpGatewayDTO,
  TCreateAgentVaultProxyDTO,
  TCreateAgentVaultServiceDTO,
  TCreateAgentVaultSessionDTO,
  TCreateAgentVaultHookDTO,
  TCreateAgentVaultSkillDTO,
  TAgentVaultOauthVariableSignInStart,
  TCreateAgentVaultVariableDTO,
  TDeleteAgentVaultPersonalValuesDTO,
  TListAgentVaultMcpToolsDTO,
  TSetAgentVaultDelegationDTO,
  TSetAgentVaultPersonalValuesDTO,
  TUpdateAgentVaultAccessBundleDTO,
  TUpdateAgentVaultMemberRolesDTO,
  TDenyAgentVaultMcpAuthorizationDTO,
  TUpdateAgentVaultMcpGatewayDTO,
  TUpdateAgentVaultProxyDTO,
  TUpdateAgentVaultServiceDTO,
  TUpdateAgentVaultSessionDTO,
  TUpdateAgentVaultSessionLogSettingsDTO,
  TUpdateAgentVaultHookDTO,
  TUpdateAgentVaultSkillDTO,
  TStartAgentVaultOauthVariableSignInDTO,
  TUpdateAgentVaultVariableDTO
} from "./types";

// A save sends the whole list, so the next edit has to start from its result, not from a refetch that
// reads a replica which may not have the write yet. A read already in flight is cancelled first, or
// it could land after this and put the old list back. The candidates are refetched, since they
// depend on who is in the delegation.
const useWriteDelegationResult = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return async (machineIdentityId: string, delegation: TAgentVaultDelegationDetail | null) => {
    const queryKey = agentVaultKeys.delegation(currentOrg.id, projectId, machineIdentityId);
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData(queryKey, delegation);
    await queryClient.invalidateQueries({
      queryKey: agentVaultKeys.availableDelegationSubjects(
        currentOrg.id,
        projectId,
        machineIdentityId
      )
    });
  };
};

export const useSetAgentVaultDelegation = (projectId: string) => {
  const writeResult = useWriteDelegationResult(projectId);
  return useMutation({
    mutationFn: async ({ machineIdentityId, ...body }: TSetAgentVaultDelegationDTO) => {
      const { data } = await apiRequest.put<{ delegation: TAgentVaultDelegationDetail }>(
        `/api/v1/agent-vault/delegations/${machineIdentityId}`,
        body,
        { params: { projectId } }
      );
      return data.delegation;
    },
    onSuccess: (delegation, { machineIdentityId }) => writeResult(machineIdentityId, delegation)
  });
};

export const useDeleteAgentVaultDelegation = (projectId: string) => {
  const writeResult = useWriteDelegationResult(projectId);
  return useMutation({
    mutationFn: async ({ machineIdentityId }: { machineIdentityId: string }) => {
      const { data } = await apiRequest.delete<{ delegation: TAgentVaultDelegation }>(
        `/api/v1/agent-vault/delegations/${machineIdentityId}`,
        { params: { projectId } }
      );
      return data.delegation;
    },
    onSuccess: (_, { machineIdentityId }) => writeResult(machineIdentityId, null)
  });
};

// Adds to the delegation without resending who is already in it, so it can't undo another change.
export const useAddAgentVaultDelegationSubjects = (projectId: string) => {
  const writeResult = useWriteDelegationResult(projectId);
  return useMutation({
    mutationFn: async ({ machineIdentityId, ...body }: TChangeAgentVaultDelegationSubjectsDTO) => {
      const { data } = await apiRequest.post<{ delegation: TAgentVaultDelegationDetail }>(
        `/api/v1/agent-vault/delegations/${machineIdentityId}/subjects`,
        body,
        { params: { projectId } }
      );
      return data.delegation;
    },
    onSuccess: (delegation, { machineIdentityId }) => writeResult(machineIdentityId, delegation)
  });
};

// null once the delegation names no one, which reads as no delegation.
export const useRemoveAgentVaultDelegationSubjects = (projectId: string) => {
  const writeResult = useWriteDelegationResult(projectId);
  return useMutation({
    mutationFn: async ({ machineIdentityId, ...body }: TChangeAgentVaultDelegationSubjectsDTO) => {
      const { data } = await apiRequest.delete<{ delegation: TAgentVaultDelegationDetail | null }>(
        `/api/v1/agent-vault/delegations/${machineIdentityId}/subjects`,
        { data: body, params: { projectId } }
      );
      return data.delegation;
    },
    onSuccess: (delegation, { machineIdentityId }) => writeResult(machineIdentityId, delegation)
  });
};

export const useCreateAgentVaultAccessBundle = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: TCreateAgentVaultAccessBundleDTO) => {
      const { data } = await apiRequest.post<{ accessBundle: TAgentVaultAccessBundle }>(
        "/api/v1/agent-vault/access-bundles",
        { ...params, projectId }
      );
      return data.accessBundle;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.accessBundles(currentOrg.id, projectId)
      });
    }
  });
};

export const useUpdateAgentVaultAccessBundle = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ accessBundleId, ...params }: TUpdateAgentVaultAccessBundleDTO) => {
      const { data } = await apiRequest.patch<{ accessBundle: TAgentVaultAccessBundle }>(
        `/api/v1/agent-vault/access-bundles/${accessBundleId}`,
        params
      );
      return data.accessBundle;
    },
    onSuccess: (_, { accessBundleId }) => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.accessBundles(currentOrg.id, projectId)
      });
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.accessBundle(currentOrg.id, projectId, accessBundleId)
      });
      // A variable's usedByServices names each service's bundle.
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.variables(currentOrg.id, projectId)
      });
      // A skill lists the bundles it is in by name, and so does a service.
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.skills(currentOrg.id, projectId) });
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.services(currentOrg.id, projectId)
      });
    }
  });
};

export const useDeleteAgentVaultAccessBundle = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (accessBundleId: string) => {
      const { data } = await apiRequest.delete<{ accessBundle: TAgentVaultAccessBundle }>(
        `/api/v1/agent-vault/access-bundles/${accessBundleId}`
      );
      return data.accessBundle;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.accessBundles(currentOrg.id, projectId)
      });
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.sessions(currentOrg.id, projectId)
      });
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.variables(currentOrg.id, projectId)
      });
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.skills(currentOrg.id, projectId) });
      // The services it held list it, in the Access column and on members' Services page.
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.services(currentOrg.id, projectId)
      });
    }
  });
};

// The service sheet renders these inline when it recognizes them (a host-pattern conflict, an authorization that
// expired or was already used) and hands the rest back to onRequestError, so the global toast must not also fire.
export const SERVICE_SAVE_HANDLED_ERROR_CODES: string[] = [
  ApiErrorTypes.BadRequestError,
  ApiErrorTypes.ConflictError,
  ApiErrorTypes.NotFoundError
];

// A service can be in any number of bundles, so a change to one refreshes every bundle, the service lists and the
// variables whose Used By names it.
const invalidateServices = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string
) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.services(orgId, projectId) }),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.accessBundles(orgId, projectId) }),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.variables(orgId, projectId) })
  ]);

// Writing a service can also change its hook, or the name a hook's Used By shows for it.
const invalidateServiceWrite = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string
) =>
  Promise.all([
    invalidateServices(queryClient, orgId, projectId),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.hooks(orgId, projectId) })
  ]);

export const useCreateAgentVaultService = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    meta: { skipValidationToast: true, handledErrorCodes: SERVICE_SAVE_HANDLED_ERROR_CODES },
    mutationFn: async (params: TCreateAgentVaultServiceDTO) => {
      const { data } = await apiRequest.post<{ service: TAgentVaultProjectService }>(
        "/api/v1/agent-vault/services",
        { ...params, projectId }
      );
      return data;
    },
    onSuccess: () => invalidateServiceWrite(queryClient, currentOrg.id, projectId)
  });
};

export const useUpdateAgentVaultService = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    meta: { skipValidationToast: true, handledErrorCodes: SERVICE_SAVE_HANDLED_ERROR_CODES },
    mutationFn: async ({ serviceId, ...params }: TUpdateAgentVaultServiceDTO) => {
      const { data } = await apiRequest.patch<{ service: TAgentVaultProjectService }>(
        `/api/v1/agent-vault/services/${serviceId}`,
        params
      );
      return data;
    },
    onSuccess: () => invalidateServiceWrite(queryClient, currentOrg.id, projectId)
  });
};

export const useDeleteAgentVaultService = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ serviceId }: { serviceId: string }) => {
      const { data } = await apiRequest.delete<{ service: TAgentVaultProjectService }>(
        `/api/v1/agent-vault/services/${serviceId}`
      );
      return data.service;
    },
    onSuccess: () => invalidateServiceWrite(queryClient, currentOrg.id, projectId)
  });
};

export const useAddAgentVaultAccessBundleService = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      accessBundleId,
      serviceIds
    }: {
      accessBundleId: string;
      serviceIds: string[];
    }) => {
      const { data } = await apiRequest.post<{
        services: TAgentVaultProjectService[];
        skipped: TAgentVaultSkippedBundleItem[];
      }>(`/api/v1/agent-vault/access-bundles/${accessBundleId}/services`, { serviceIds });
      return data;
    },
    onSuccess: () => invalidateServices(queryClient, currentOrg.id, projectId)
  });
};

export const useRemoveAgentVaultAccessBundleService = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      accessBundleId,
      serviceId
    }: {
      accessBundleId: string;
      serviceId: string;
    }) => {
      const { data } = await apiRequest.delete<{ service: TAgentVaultProjectService }>(
        `/api/v1/agent-vault/access-bundles/${accessBundleId}/services/${serviceId}`
      );
      return data.service;
    },
    onSuccess: () => invalidateServices(queryClient, currentOrg.id, projectId)
  });
};

export const useAddAgentVaultAccessBundleMembers = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ accessBundleId, ...params }: TAddAgentVaultMembersDTO) => {
      const { data } = await apiRequest.post<
        TAgentVaultMemberWriteResult<TAgentVaultGrantedMember>
      >(`/api/v1/agent-vault/access-bundles/${accessBundleId}/members`, params);
      return data;
    },
    // accessBundles() prefixes accessBundle(), so it covers the bundle's members too. Invalidating
    // both would refetch them twice, since the member check can't be cancelled midway.
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.accessBundles(currentOrg.id, projectId)
      });
      // A grant changes which services the caller reaches and the bundles listed beside each one.
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.services(currentOrg.id, projectId)
      });
    }
  });
};

export const useRevokeAgentVaultAccessBundleMembers = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ accessBundleId, ...params }: TAddAgentVaultMembersDTO) => {
      const { data } = await apiRequest.delete<TAgentVaultMemberWriteResult<TAgentVaultActorRef>>(
        `/api/v1/agent-vault/access-bundles/${accessBundleId}/members`,
        { data: params }
      );
      return data;
    },
    // accessBundles() prefixes accessBundle(), so it covers the bundle's members too. Invalidating
    // both would refetch them twice, since the member check can't be cancelled midway.
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.accessBundles(currentOrg.id, projectId)
      });
      // A grant changes which services the caller reaches and the bundles listed beside each one.
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.services(currentOrg.id, projectId)
      });
    }
  });
};

// A bundle's own read, which carries who can reach each of its services. The bundle list and a bundle's members and
// skills sit one level deeper.
export const isAgentVaultAccessBundleDetailKey =
  (orgId: string, projectId: string) => (query: { queryKey: readonly unknown[] }) => {
    const [, keyOrgId, keyProjectId, scope] = query.queryKey;
    return (
      keyOrgId === orgId &&
      keyProjectId === projectId &&
      scope === "access-bundles" &&
      query.queryKey.length === agentVaultKeys.accessBundles(orgId, projectId).length + 1
    );
  };

// A grant changes its target's members and which services or skills its holders reach. Each key prefixes its target's
// own, so it covers the target's members too: invalidating both would refetch a bundle's member check twice, since it
// can't be cancelled midway.
const invalidateGrants = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string,
  { type }: TAgentVaultGrantTarget
) => {
  if (type === AgentVaultGrantTargetType.Skill)
    return queryClient.invalidateQueries({ queryKey: agentVaultKeys.skills(orgId, projectId) });
  // A grant changes which services the caller reaches and the bundles listed beside each one.
  const services = queryClient.invalidateQueries({
    queryKey: agentVaultKeys.services(orgId, projectId)
  });
  if (type === AgentVaultGrantTargetType.Service)
    return Promise.all([
      services,
      queryClient.invalidateQueries({
        predicate: isAgentVaultAccessBundleDetailKey(orgId, projectId)
      })
    ]);
  return Promise.all([
    services,
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.accessBundles(orgId, projectId) })
  ]);
};

export const addAgentVaultGrants = async ({ target, ...params }: TAddAgentVaultGrantsDTO) => {
  const temporary = params.expiry !== undefined;
  if (temporary && target.type === AgentVaultGrantTargetType.Skill) {
    throw new Error("Direct skill grants do not support expiration.");
  }
  const path = agentVaultGrantMembersPath(target);
  const { data } = await apiRequest.post<TAgentVaultMemberWriteResult<TAgentVaultGrantedMember>>(
    temporary ? `${path}/temporary` : path,
    params
  );
  if (
    temporary &&
    data.members.some(
      ({ expiresAt, grantedAt }) => !expiresAt || !(Date.parse(expiresAt) > Date.parse(grantedAt))
    )
  ) {
    throw new Error(
      "The server didn't confirm an expiration. Check the granted access before retrying."
    );
  }
  return data;
};

export const useAddAgentVaultGrants = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: addAgentVaultGrants,
    onSettled: (_, __, { target }) =>
      invalidateGrants(queryClient, currentOrg.id, projectId, target)
  });
};

export const useRevokeAgentVaultGrants = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ target, ...params }: TChangeAgentVaultGrantsDTO) => {
      const { data } = await apiRequest.delete<TAgentVaultMemberWriteResult<TAgentVaultActorRef>>(
        agentVaultGrantMembersPath(target),
        { data: params }
      );
      return data;
    },
    onSuccess: (_, { target }) => invalidateGrants(queryClient, currentOrg.id, projectId, target)
  });
};

// The create session form shows a refused service or skill under its field, and toasts any other 400 itself.
export const CREATE_SESSION_HANDLED_ERROR_CODES: string[] = [
  ApiErrorTypes.BadRequestError,
  ...Object.values(AgentVaultSessionErrorCode)
];

export const useCreateAgentVaultSession = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    meta: { handledErrorCodes: CREATE_SESSION_HANDLED_ERROR_CODES },
    mutationFn: async (params: TCreateAgentVaultSessionDTO) => {
      const { data } = await apiRequest.post<{ session: TAgentVaultMintedSession }>(
        "/api/v1/agent-vault/sessions",
        { ...params, projectId }
      );
      return data.session;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.sessions(currentOrg.id, projectId)
      });
    }
  });
};

export const useUpdateAgentVaultSession = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ sessionId, label, metadata }: TUpdateAgentVaultSessionDTO) => {
      const { data } = await apiRequest.patch<{ session: TAgentVaultSession }>(
        `/api/v1/agent-vault/sessions/${sessionId}`,
        { label, metadata }
      );
      return data.session;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.sessions(currentOrg.id, projectId)
      });
    }
  });
};

export const useRevokeAgentVaultSession = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (sessionId: string) => {
      const { data } = await apiRequest.post<{
        session: { id: string; revokedAt: string | null };
      }>(`/api/v1/agent-vault/sessions/${sessionId}/revoke`);
      return data.session;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.sessions(currentOrg.id, projectId)
      });
    }
  });
};

export const useCreateAgentVaultProxy = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    // The form shows these in the dialog, a taken name beside the Name field.
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError, ApiErrorTypes.ConflictError] },
    mutationFn: async (params: TCreateAgentVaultProxyDTO) => {
      const { data } = await apiRequest.post<TAgentVaultProxyWithToken>(
        "/api/v1/agent-vault/proxies",
        { ...params, projectId }
      );
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.proxies(currentOrg.id, projectId) });
    }
  });
};

export const useUpdateAgentVaultProxy = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError, ApiErrorTypes.ConflictError] },
    mutationFn: async ({ proxyId, ...params }: TUpdateAgentVaultProxyDTO) => {
      const { data } = await apiRequest.patch<{ proxy: TAgentVaultProxy }>(
        `/api/v1/agent-vault/proxies/${proxyId}`,
        params
      );
      return data.proxy;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.proxies(currentOrg.id, projectId) });
    }
  });
};

export const useDeleteAgentVaultProxy = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (proxyId: string) => {
      const { data } = await apiRequest.delete<{ proxy: { id: string; name: string } }>(
        `/api/v1/agent-vault/proxies/${proxyId}`
      );
      return data.proxy;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.proxies(currentOrg.id, projectId) });
    }
  });
};

export const useRotateAgentVaultProxyToken = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (proxyId: string) => {
      const { data } = await apiRequest.post<TAgentVaultProxyWithToken>(
        `/api/v1/agent-vault/proxies/${proxyId}/token-auth/proxy-token`
      );
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.proxies(currentOrg.id, projectId) });
    }
  });
};

export const useRevokeAgentVaultProxyAccess = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (proxyId: string) => {
      const { data } = await apiRequest.post<{ proxy: TAgentVaultProxy }>(
        `/api/v1/agent-vault/proxies/${proxyId}/revoke`
      );
      return data.proxy;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.proxies(currentOrg.id, projectId) });
    }
  });
};

export const useCreateAgentVaultMcpGateway = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    // The form shows these beside the field they're about, such as a public URL another MCP gateway uses.
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError, ApiErrorTypes.ConflictError] },
    mutationFn: async (params: TCreateAgentVaultMcpGatewayDTO) => {
      const { data } = await apiRequest.post<TAgentVaultMcpGatewayWithToken>(
        "/api/v1/agent-vault/mcp-gateways",
        { ...params, projectId }
      );
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.mcpGateways(currentOrg.id, projectId)
      });
    }
  });
};

export const useUpdateAgentVaultMcpGateway = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError, ApiErrorTypes.ConflictError] },
    mutationFn: async ({ mcpGatewayId, ...params }: TUpdateAgentVaultMcpGatewayDTO) => {
      const { data } = await apiRequest.patch<{ mcpGateway: TAgentVaultMcpGateway }>(
        `/api/v1/agent-vault/mcp-gateways/${mcpGatewayId}`,
        params
      );
      return data.mcpGateway;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.mcpGateways(currentOrg.id, projectId)
      });
    }
  });
};

export const useDeleteAgentVaultMcpGateway = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (mcpGatewayId: string) => {
      const { data } = await apiRequest.delete<{ mcpGateway: { id: string; name: string } }>(
        `/api/v1/agent-vault/mcp-gateways/${mcpGatewayId}`
      );
      return data.mcpGateway;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.mcpGateways(currentOrg.id, projectId)
      });
    }
  });
};

export const useRotateAgentVaultMcpGatewayToken = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (mcpGatewayId: string) => {
      const { data } = await apiRequest.post<TAgentVaultMcpGatewayWithToken>(
        `/api/v1/agent-vault/mcp-gateways/${mcpGatewayId}/token-auth/mcp-gateway-token`
      );
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.mcpGateways(currentOrg.id, projectId)
      });
    }
  });
};

export const useRevokeAgentVaultMcpGatewayAccess = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (mcpGatewayId: string) => {
      const { data } = await apiRequest.post<{ mcpGateway: TAgentVaultMcpGateway }>(
        `/api/v1/agent-vault/mcp-gateways/${mcpGatewayId}/revoke`
      );
      return data.mcpGateway;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.mcpGateways(currentOrg.id, projectId)
      });
    }
  });
};

// Removing a product member strips their bundle grants, so the bundle queries go too.
const invalidateMembers = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string
) => {
  queryClient.invalidateQueries({ queryKey: agentVaultKeys.members(orgId, projectId) });
  queryClient.invalidateQueries({ queryKey: agentVaultKeys.accessBundles(orgId, projectId) });
  // A removal takes the member's service and skill grants, which the services' access counts include.
  queryClient.invalidateQueries({ queryKey: agentVaultKeys.services(orgId, projectId) });
  queryClient.invalidateQueries({ queryKey: agentVaultKeys.skills(orgId, projectId) });
};

export const useAddAgentVaultMembers = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (dto: TAddAgentVaultProductMembersDTO) => {
      const { data } = await apiRequest.post<
        TAgentVaultMemberWriteResult<
          TAgentVaultWrittenMember,
          TAgentVaultActorRef & { identifier: string }
        >
      >("/api/v1/agent-vault/members", { ...dto, projectId });
      return data;
    },
    onSuccess: () => invalidateMembers(queryClient, currentOrg.id, projectId)
  });
};

export const useUpdateAgentVaultMemberRoles = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (dto: TUpdateAgentVaultMemberRolesDTO) => {
      const { data } = await apiRequest.patch<
        TAgentVaultMemberWriteResult<TAgentVaultWrittenMember>
      >("/api/v1/agent-vault/members", { ...dto, projectId });
      return data;
    },
    onSuccess: () => invalidateMembers(queryClient, currentOrg.id, projectId)
  });
};

export const useRevokeAgentVaultMembers = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (dto: TAgentVaultActorIdsDTO) => {
      const { data } = await apiRequest.delete<TAgentVaultMemberWriteResult<TAgentVaultActorRef>>(
        "/api/v1/agent-vault/members",
        { data: { ...dto, projectId } }
      );
      return data;
    },
    onSuccess: () => invalidateMembers(queryClient, currentOrg.id, projectId)
  });
};

export const useUpdateAgentVaultSessionLogSettings = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (params: TUpdateAgentVaultSessionLogSettingsDTO) => {
      const { data } = await apiRequest.patch<TAgentVaultSessionLogSettingsState>(
        "/api/v1/agent-vault/settings/session-logs",
        params,
        { params: { projectId } }
      );
      return data;
    },
    onSuccess: (state) => {
      queryClient.setQueryData(agentVaultKeys.sessionLogSettings(currentOrg.id, projectId), state);
      // Reset, not invalidate: the cached result may be for the previous bucket.
      queryClient.resetQueries({
        queryKey: agentVaultKeys.sessionLogCorsProbe(currentOrg.id, projectId)
      });
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.sessionLogHealth(currentOrg.id, projectId)
      });
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.sessions(currentOrg.id, projectId)
      });
    }
  });
};

// A rename changes the keys each service's variableReferences, and each personal value's, reports, so those refresh
// too.
const invalidateVariables = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string
) => invalidateServices(queryClient, orgId, projectId);

export const useCreateAgentVaultVariable = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: TCreateAgentVaultVariableDTO) => {
      const { data } = await apiRequest.post<{ variable: TAgentVaultVariable }>(
        "/api/v1/agent-vault/variables",
        { ...params, projectId }
      );
      return data.variable;
    },
    onSuccess: () => invalidateVariables(queryClient, currentOrg.id, projectId)
  });
};

export const useUpdateAgentVaultVariable = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ variableId, ...params }: TUpdateAgentVaultVariableDTO) => {
      const { data } = await apiRequest.patch<{ variable: TAgentVaultVariable }>(
        `/api/v1/agent-vault/variables/${variableId}`,
        params
      );
      return data.variable;
    },
    onSuccess: () => invalidateVariables(queryClient, currentOrg.id, projectId)
  });
};

export const useDeleteAgentVaultVariable = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (variableId: string) => {
      const { data } = await apiRequest.delete<{ variable: TAgentVaultVariable }>(
        `/api/v1/agent-vault/variables/${variableId}`
      );
      return data.variable;
    },
    onSuccess: () => invalidateVariables(queryClient, currentOrg.id, projectId)
  });
};

// The sign-in itself is written into the variable when the callback page completes it, so the variables and the
// services that use them are refreshed once the poll sees it finish, with useRefreshAgentVaultVariables.
export const useStartAgentVaultOauthVariableSignIn = () =>
  useMutation({
    // The variable dialog shows every failure in place, discovery and registration ones naming the server.
    meta: { skipErrorToast: true },
    mutationFn: async ({ variableId, ...params }: TStartAgentVaultOauthVariableSignInDTO) => {
      const { data } = await apiRequest.post<TAgentVaultOauthVariableSignInStart>(
        `/api/v1/agent-vault/variables/${variableId}/authorizations`,
        params
      );
      return data;
    }
  });

export const useRefreshAgentVaultVariables = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return () => invalidateVariables(queryClient, currentOrg.id, projectId);
};

// A mutation rather than a query, so a revealed value never enters the query cache.
export const useRevealAgentVaultVariableValue = () =>
  useMutation({
    mutationFn: async (variableId: string) => {
      const { data } = await apiRequest.get<{ value: string }>(
        `/api/v1/agent-vault/variables/${variableId}/value`
      );
      return data.value;
    }
  });

export const useCreateAgentVaultOauthAuthorization = () =>
  useMutation({
    // The Authorize card shows every failure in place, discovery and registration ones naming the server.
    meta: { skipErrorToast: true },
    mutationFn: async (params: TCreateAgentVaultOauthAuthorizationDTO) => {
      const { data } = await apiRequest.post<TCreateAgentVaultOauthAuthorizationResponse>(
        "/api/v1/agent-vault/oauth/authorizations",
        params
      );
      return data;
    }
  });

export const useCompleteAgentVaultOauthAuthorization = () =>
  useMutation({
    // The callback page shows every outcome itself.
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError, ApiErrorTypes.NotFoundError] },
    mutationFn: async ({
      authorizationId,
      ...params
    }: TCompleteAgentVaultOauthAuthorizationDTO) => {
      const { data } = await apiRequest.post<{ authorization: TAgentVaultOauthAuthorization }>(
        `/api/v1/agent-vault/oauth/authorizations/${encodeURIComponent(authorizationId)}/complete`,
        params
      );
      return data.authorization;
    }
  });

// A read, but its body can carry a credential, and it only runs when the admin asks.
export const useListAgentVaultMcpTools = () =>
  useMutation({
    // The Tools step shows the server's failure in place.
    meta: { skipErrorToast: true },
    mutationFn: async (params: TListAgentVaultMcpToolsDTO) => {
      const { data } = await apiRequest.post<{ tools: TAgentVaultMcpTool[] }>(
        "/api/v1/agent-vault/services/mcp-tools/list",
        params
      );
      return data.tools;
    }
  });

// The status shows on bundle and service reads and the bundle list, and Used By on personal variables follows the
// references.
const invalidatePersonalValues = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string
) => invalidateServices(queryClient, orgId, projectId);

// The service changed under the dialog, so its copy is stale: reload it before the member saves again.
const reloadPersonalValuesOnConflict = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string,
  error: unknown
) => {
  if (axios.isAxiosError(error) && error.response?.status === 409) {
    invalidatePersonalValues(queryClient, orgId, projectId).catch(() => undefined);
  }
};

export const useSetAgentVaultPersonalValues = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ serviceId, ...params }: TSetAgentVaultPersonalValuesDTO) => {
      const { data } = await apiRequest.patch<{ personalValues: TAgentVaultPersonalValues }>(
        `/api/v1/agent-vault/services/${serviceId}/personal-values`,
        params
      );
      return data.personalValues;
    },
    onSuccess: () => invalidatePersonalValues(queryClient, currentOrg.id, projectId),
    onError: (error) => reloadPersonalValuesOnConflict(queryClient, currentOrg.id, projectId, error)
  });
};

export const useConnectAgentVaultPersonalOauth = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ serviceId, ...params }: TConnectAgentVaultPersonalOauthDTO) => {
      const { data } = await apiRequest.post<{ personalValues: TAgentVaultPersonalValues }>(
        `/api/v1/agent-vault/services/${serviceId}/personal-values/oauth-connection`,
        params
      );
      return data.personalValues;
    },
    onSuccess: () => invalidatePersonalValues(queryClient, currentOrg.id, projectId),
    onError: (error) => reloadPersonalValuesOnConflict(queryClient, currentOrg.id, projectId, error)
  });
};

export const useDeleteAgentVaultPersonalValues = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ serviceId }: TDeleteAgentVaultPersonalValuesDTO) => {
      const { data } = await apiRequest.delete<{ personalValues: TAgentVaultPersonalValues }>(
        `/api/v1/agent-vault/services/${serviceId}/personal-values`
      );
      return data.personalValues;
    },
    onSuccess: () => invalidatePersonalValues(queryClient, currentOrg.id, projectId)
  });
};

// Matches every access bundle's skill list, whose rows show each skill's latest version.
const isAccessBundleSkillsKey =
  (orgId: string, projectId: string) => (query: { queryKey: readonly unknown[] }) => {
    const [, keyOrgId, keyProjectId, scope, , leaf] = query.queryKey;
    return (
      keyOrgId === orgId &&
      keyProjectId === projectId &&
      scope === "access-bundles" &&
      leaf === "skills"
    );
  };

const invalidateSkillVersionChange = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string,
  skillId: string
) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: agentVaultKeys.skill(orgId, projectId, skillId),
      exact: true
    }),
    queryClient.invalidateQueries({
      queryKey: agentVaultKeys.skillVersions(orgId, projectId, skillId),
      exact: true
    }),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.skillLists(orgId, projectId) }),
    queryClient.invalidateQueries({ predicate: isAccessBundleSkillsKey(orgId, projectId) })
  ]);

export const useCreateAgentVaultSkill = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: TCreateAgentVaultSkillDTO) => {
      const { data } = await apiRequest.post<{
        skill: TAgentVaultSkillSummary;
        version: TAgentVaultSkillVersion;
      }>("/api/v1/agent-vault/skills", { ...params, projectId });
      return data;
    },
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.skillLists(currentOrg.id, projectId)
      })
  });
};

/** A save sent with a `baseVersion` that is no longer the latest. The caller shows it, so no toast is raised. */
export class SkillVersionConflictError extends Error {
  latestVersion: number;

  constructor(message: string, latestVersion: number) {
    super(message);
    this.latestVersion = latestVersion;
  }
}

const STALE_BASE_VERSION_RE = /^Version (\d+) was published after you opened this skill\./;

export const useUpdateAgentVaultSkill = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ skillId, ...params }: TUpdateAgentVaultSkillDTO) => {
      try {
        const { data } = await apiRequest.patch<{
          skill: TAgentVaultSkillSummary;
          version: TAgentVaultSkillVersion;
          unchanged: boolean;
        }>(`/api/v1/agent-vault/skills/${skillId}`, params);
        return data;
      } catch (error) {
        const message: unknown = axios.isAxiosError(error)
          ? error.response?.data?.message
          : undefined;
        const match =
          axios.isAxiosError(error) && error.response?.status === 409 && typeof message === "string"
            ? STALE_BASE_VERSION_RE.exec(message)
            : null;
        if (match) throw new SkillVersionConflictError(message as string, Number(match[1]));
        throw error;
      }
    },
    onSuccess: (_, { skillId }) =>
      invalidateSkillVersionChange(queryClient, currentOrg.id, projectId, skillId),
    onError: (error, { skillId }) => {
      if (error instanceof SkillVersionConflictError) {
        invalidateSkillVersionChange(queryClient, currentOrg.id, projectId, skillId).catch(
          () => undefined
        );
      }
    }
  });
};

export const useRestoreAgentVaultSkillVersion = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ skillId, version }: { skillId: string; version: number }) => {
      const { data } = await apiRequest.post<{
        version: TAgentVaultSkillVersion;
        unchanged: boolean;
      }>(`/api/v1/agent-vault/skills/${skillId}/versions/${version}/restore`);
      return data;
    },
    onSuccess: (_, { skillId }) =>
      invalidateSkillVersionChange(queryClient, currentOrg.id, projectId, skillId)
  });
};

export const useDeleteAgentVaultSkill = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (skillId: string) => {
      const { data } = await apiRequest.delete<{ skill: TAgentVaultSkillSummary }>(
        `/api/v1/agent-vault/skills/${skillId}`
      );
      return data.skill;
    },
    // The skill's own queries are dropped rather than invalidated, which would refetch them only to get 404s. A page
    // still showing the skill drops its queries once it has navigated away.
    onSuccess: (_, skillId) => {
      queryClient.removeQueries({
        queryKey: agentVaultKeys.skill(currentOrg.id, projectId, skillId),
        type: "inactive"
      });
      return Promise.all([
        queryClient.invalidateQueries({
          queryKey: agentVaultKeys.skillLists(currentOrg.id, projectId)
        }),
        queryClient.invalidateQueries({
          predicate: isAccessBundleSkillsKey(currentOrg.id, projectId)
        })
      ]);
    }
  });
};

const invalidateBundleSkillChange = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string,
  { accessBundleId, skillIds }: { accessBundleId: string; skillIds: string[] }
) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: agentVaultKeys.accessBundleSkills(orgId, projectId, accessBundleId)
    }),
    ...skillIds.map((skillId) =>
      queryClient.invalidateQueries({
        queryKey: agentVaultKeys.skill(orgId, projectId, skillId),
        exact: true
      })
    ),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.skillLists(orgId, projectId) })
  ]);

export const useAddAgentVaultAccessBundleSkill = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      accessBundleId,
      skillIds
    }: {
      accessBundleId: string;
      skillIds: string[];
    }) => {
      const { data } = await apiRequest.post<{
        skills: TAgentVaultBundleSkill[];
        skipped: TAgentVaultSkippedBundleItem[];
      }>(`/api/v1/agent-vault/access-bundles/${accessBundleId}/skills`, { skillIds });
      return data;
    },
    onSuccess: (_, params) =>
      invalidateBundleSkillChange(queryClient, currentOrg.id, projectId, params)
  });
};

export const useRemoveAgentVaultAccessBundleSkill = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      accessBundleId,
      skillId
    }: {
      accessBundleId: string;
      skillId: string;
    }) => {
      const { data } = await apiRequest.delete<{ skill: TAgentVaultBundleSkill }>(
        `/api/v1/agent-vault/access-bundles/${accessBundleId}/skills/${skillId}`
      );
      return data.skill;
    },
    onSuccess: (_, { accessBundleId, skillId }) =>
      invalidateBundleSkillChange(queryClient, currentOrg.id, projectId, {
        accessBundleId,
        skillIds: [skillId]
      })
  });
};

// Services are refetched too, and the bundles that list them, since a service's read names its hook.
const invalidateHookChange = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  projectId: string
) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.hooks(orgId, projectId) }),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.services(orgId, projectId) }),
    queryClient.invalidateQueries({ queryKey: agentVaultKeys.accessBundles(orgId, projectId) })
  ]);

export const useCreateAgentVaultHook = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: TCreateAgentVaultHookDTO) => {
      const { data } = await apiRequest.post<{ hook: TAgentVaultHook }>(
        "/api/v1/agent-vault/hooks",
        { ...params, projectId }
      );
      return data.hook;
    },
    onSuccess: () => invalidateHookChange(queryClient, currentOrg.id, projectId)
  });
};

export const useUpdateAgentVaultHook = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ hookId, ...params }: TUpdateAgentVaultHookDTO) => {
      const { data } = await apiRequest.patch<{ hook: TAgentVaultHook }>(
        `/api/v1/agent-vault/hooks/${hookId}`,
        params
      );
      return data.hook;
    },
    onSuccess: () => invalidateHookChange(queryClient, currentOrg.id, projectId)
  });
};

export const useDeleteAgentVaultHook = (projectId: string) => {
  const { currentOrg } = useOrganization();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (hookId: string) => {
      const { data } = await apiRequest.delete<{ hook: TAgentVaultHook }>(
        `/api/v1/agent-vault/hooks/${hookId}`
      );
      return data.hook;
    },
    // Dropped rather than invalidated, which would refetch it only to get a 404.
    onSuccess: (_, hookId) => {
      queryClient.removeQueries({
        queryKey: agentVaultKeys.hook(currentOrg.id, projectId, hookId),
        type: "inactive"
      });
      return invalidateHookChange(queryClient, currentOrg.id, projectId);
    }
  });
};

// RPC-shaped like core's consent: the server records the approval and answers with where to send the browser.
export const useCreateAgentVaultMcpAuthorization = () =>
  useMutation({
    mutationFn: async ({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      scope,
      resource,
      orgId,
      projectId
    }: TCreateAgentVaultMcpAuthorizationDTO) => {
      const { data } = await apiRequest.post<{ authorization: { callbackUrl: string } }>(
        "/api/v1/agent-vault/mcp/authorizations",
        {
          client_id: clientId,
          redirect_uri: redirectUri,
          state,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          scope,
          resource,
          orgId,
          projectId
        }
      );
      return data.authorization;
    }
  });

// Builds the access_denied redirect only for a client and redirect URI the server accepts.
export const useDenyAgentVaultMcpAuthorization = () =>
  useMutation({
    mutationFn: async ({ clientId, redirectUri, state }: TDenyAgentVaultMcpAuthorizationDTO) => {
      const { data } = await apiRequest.post<{ authorization: { callbackUrl: string } }>(
        "/api/v1/agent-vault/mcp/authorizations/deny",
        { client_id: clientId, redirect_uri: redirectUri, state }
      );
      return data.authorization;
    }
  });
