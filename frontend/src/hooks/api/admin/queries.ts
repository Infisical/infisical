import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import {
  AdminGetEmailDomainsFilters,
  AdminGetIdentitiesFilters,
  AdminGetOrganizationsFilters,
  AdminGetUsersFilters,
  AdminIntegrationsConfig,
  TEncryptionKeyRotationsPage,
  TEncryptionRootKey,
  TGetEmailDomainsResponse,
  TGetEnvOverrides,
  TGetIdentitiesResponse,
  TGetInvalidatingCacheStatus,
  TGetOrganizationsResponse,
  TGetServerRootKmsEncryptionDetails,
  TGetUsersResponse,
  TInternalRootKeyGeneration,
  TInternalRootKeyReencryptionProgress,
  TServerConfig
} from "./types";

export const adminStandaloneKeys = {
  getUsers: "get-users",
  getOrganizations: "get-organizations",
  getIdentities: "get-identities",
  getEmailDomains: "get-email-domains"
};

export const adminQueryKeys = {
  serverConfig: () => ["server-config"] as const,
  getUsers: (filters: AdminGetUsersFilters) => [adminStandaloneKeys.getUsers, { filters }] as const,
  getOrganizations: (filters?: AdminGetOrganizationsFilters) =>
    [adminStandaloneKeys.getOrganizations, ...(filters ? [{ filters }] : [])] as const,
  getIdentities: (filters: AdminGetIdentitiesFilters) =>
    [adminStandaloneKeys.getIdentities, { filters }] as const,
  getAdminSlackConfig: () => ["admin-slack-config"] as const,
  getServerEncryptionStrategies: () => ["server-encryption-strategies"] as const,
  getEncryptionRootKey: () => ["server-encryption-root-key"] as const,
  getEncryptionKeyRotations: (filters: { offset: number; limit: number }) =>
    ["server-encryption-key-rotations", filters] as const,
  getInternalRootKeyGenerations: () => ["server-internal-root-key-generations"] as const,
  getInternalRootKeyReencryptionProgress: () =>
    ["server-internal-root-key-reencryption-progress"] as const,
  getInvalidateCache: () => ["admin-invalidate-cache"] as const,
  getAdminIntegrationsConfig: () => ["admin-integrations-config"] as const,
  getEnvOverrides: () => ["env-overrides"] as const,
  getEmailDomains: (filters: AdminGetEmailDomainsFilters) =>
    [adminStandaloneKeys.getEmailDomains, { filters }] as const
};

export const fetchServerConfig = async () => {
  const { data } = await apiRequest.get<{ config: TServerConfig }>("/api/v1/admin/config");
  return data.config;
};

export const useAdminGetOrganizations = (filters: AdminGetOrganizationsFilters) => {
  return useQuery({
    queryKey: adminQueryKeys.getOrganizations(filters),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetOrganizationsResponse>(
        "/api/v1/admin/organization-management/organizations",
        {
          params: {
            ...filters
          }
        }
      );

      return { organizations: data.organizations, totalCount: data.total };
    },
    placeholderData: (previousData) => previousData
  });
};

export const useGetServerConfig = ({
  options = {}
}: {
  options?: Omit<
    UseQueryOptions<
      TServerConfig,
      unknown,
      TServerConfig,
      ReturnType<typeof adminQueryKeys.serverConfig>
    >,
    "queryKey" | "queryFn"
  >;
} = {}) =>
  useQuery({
    queryKey: adminQueryKeys.serverConfig(),
    queryFn: fetchServerConfig,
    ...options,
    enabled: options?.enabled ?? true
  });

export const useAdminGetUsers = (filters: AdminGetUsersFilters) => {
  return useQuery({
    queryKey: adminQueryKeys.getUsers(filters),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetUsersResponse>(
        "/api/v1/admin/user-management/users",
        {
          params: {
            ...filters
          }
        }
      );

      return { users: data.users, totalCount: data.total };
    },
    placeholderData: (previousData) => previousData
  });
};

export const useAdminGetIdentities = (filters: AdminGetIdentitiesFilters) => {
  return useQuery({
    queryKey: adminQueryKeys.getIdentities(filters),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetIdentitiesResponse>(
        "/api/v1/admin/identity-management/identities",
        {
          params: {
            ...filters
          }
        }
      );

      return { identities: data.identities, totalCount: data.total };
    },
    placeholderData: (previousData) => previousData
  });
};

export const useGetAdminIntegrationsConfig = () => {
  return useQuery({
    queryKey: adminQueryKeys.getAdminIntegrationsConfig(),
    queryFn: async () => {
      const { data } = await apiRequest.get<AdminIntegrationsConfig>("/api/v1/admin/integrations");

      return data;
    }
  });
};

export const useGetServerRootKmsEncryptionDetails = () => {
  return useQuery({
    queryKey: adminQueryKeys.getServerEncryptionStrategies(),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetServerRootKmsEncryptionDetails>(
        "/api/v1/admin/encryption-strategies"
      );

      return data;
    }
  });
};

export const useGetEncryptionRootKey = () => {
  return useQuery({
    queryKey: adminQueryKeys.getEncryptionRootKey(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ rootKey: TEncryptionRootKey }>(
        "/api/v1/admin/encryption/root-key"
      );

      return data.rootKey;
    }
  });
};

export const useGetEncryptionKeyRotations = ({
  offset,
  limit
}: {
  offset: number;
  limit: number;
}) => {
  return useQuery({
    queryKey: adminQueryKeys.getEncryptionKeyRotations({ offset, limit }),
    queryFn: async () => {
      const { data } = await apiRequest.get<TEncryptionKeyRotationsPage>(
        "/api/v1/admin/encryption/root-key/rotations",
        { params: { offset, limit } }
      );

      return data;
    }
  });
};

export const useGetInternalRootKeyGenerations = () => {
  return useQuery({
    queryKey: adminQueryKeys.getInternalRootKeyGenerations(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ generations: TInternalRootKeyGeneration[] }>(
        "/api/v1/admin/encryption/internal-root-key/generations"
      );

      return data.generations;
    }
  });
};

const INTERNAL_ROOT_KEY_REENCRYPTION_POLL_MS = 3000;

export const useGetInternalRootKeyReencryptionProgress = () => {
  return useQuery({
    queryKey: adminQueryKeys.getInternalRootKeyReencryptionProgress(),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        reencryption: TInternalRootKeyReencryptionProgress;
      }>("/api/v1/admin/encryption/internal-root-key/reencryption/progress");

      return data.reencryption;
    },
    refetchInterval: (query) =>
      query.state.data?.status === "in_progress" ? INTERNAL_ROOT_KEY_REENCRYPTION_POLL_MS : false
  });
};

export const useGetInvalidatingCacheStatus = (enabled = true) => {
  return useQuery({
    queryKey: adminQueryKeys.getInvalidateCache(),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetInvalidatingCacheStatus>(
        "/api/v1/admin/invalidating-cache-status"
      );

      return data.invalidating;
    },
    enabled,
    refetchInterval: (query) => (query.state.data ? 10_000 : false)
  });
};

export const useGetEnvOverrides = () => {
  return useQuery({
    queryKey: adminQueryKeys.getEnvOverrides(),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetEnvOverrides>("/api/v1/admin/env-overrides");
      return data;
    }
  });
};

export const useAdminGetEmailDomains = (filters: AdminGetEmailDomainsFilters) => {
  return useQuery({
    queryKey: adminQueryKeys.getEmailDomains(filters),
    queryFn: async () => {
      const { data } = await apiRequest.get<TGetEmailDomainsResponse>(
        "/api/v1/admin/email-domain-management/domains",
        { params: { ...filters } }
      );
      return { emailDomains: data.emailDomains, totalCount: data.total };
    },
    placeholderData: (previousData) => previousData
  });
};
