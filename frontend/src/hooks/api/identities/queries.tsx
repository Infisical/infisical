import { keepPreviousData, queryOptions, useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { useOrganization } from "@app/context";
import { TReactQueryOptions } from "@app/types/reactQuery";

import { TListActorProjectMembershipsParams } from "../projects/types";
import {
  ClientSecretData,
  IdentityAccessToken,
  IdentityAliCloudAuth,
  IdentityAwsAuth,
  IdentityAzureAuth,
  IdentityGcpAuth,
  IdentityJwtAuth,
  IdentityKubernetesAuth,
  IdentityLdapAuth,
  IdentityMembershipOrg,
  IdentityMembershipSearchResult,
  IdentityOciAuth,
  IdentityOidcAuth,
  IdentityProjectMembershipV1,
  IdentitySpiffeAuth,
  IdentityTlsCertAuth,
  IdentityTokenAuth,
  IdentityUniversalAuth,
  SearchIdentitiesScope,
  TCountIdentitiesDTO,
  TIdentityMembershipCounts,
  TSearchIdentitiesDTO
} from "./types";

export const identitiesKeys = {
  getIdentityById: (identityId: string) => [{ identityId }, "identity"] as const,
  searchIdentitiesRoot: ["identity", "search"] as const,
  searchIdentities: (dto: TSearchIdentitiesDTO) =>
    [...identitiesKeys.searchIdentitiesRoot, dto] as const,
  countIdentitiesRoot: ["identity", "search", "count"] as const,
  countIdentities: (dto: TCountIdentitiesDTO) =>
    [...identitiesKeys.countIdentitiesRoot, dto] as const,
  getIdentityUniversalAuth: (identityId: string) =>
    [{ identityId }, "identity-universal-auth"] as const,
  getIdentityUniversalAuthClientSecrets: (identityId: string) =>
    [{ identityId }, "identity-universal-auth-client-secrets"] as const,
  getIdentityKubernetesAuth: (identityId: string) =>
    [{ identityId }, "identity-kubernetes-auth"] as const,
  getIdentityGcpAuth: (identityId: string) => [{ identityId }, "identity-gcp-auth"] as const,
  getIdentityOidcAuth: (identityId: string) => [{ identityId }, "identity-oidc-auth"] as const,
  getIdentityAwsAuth: (identityId: string) => [{ identityId }, "identity-aws-auth"] as const,
  getIdentityTlsCertAuth: (identityId: string) =>
    [{ identityId }, "identity-tls-cert-auth"] as const,
  getIdentityAliCloudAuth: (identityId: string) =>
    [{ identityId }, "identity-alicloud-auth"] as const,
  getIdentityOciAuth: (identityId: string) => [{ identityId }, "identity-oci-auth"] as const,
  getIdentityAzureAuth: (identityId: string) => [{ identityId }, "identity-azure-auth"] as const,
  getIdentityTokenAuth: (identityId: string) => [{ identityId }, "identity-token-auth"] as const,
  getIdentityJwtAuth: (identityId: string) => [{ identityId }, "identity-jwt-auth"] as const,
  getIdentitySpiffeAuth: (identityId: string) => [{ identityId }, "identity-spiffe-auth"] as const,
  getIdentityLdapAuth: (identityId: string) => [{ identityId }, "identity-ldap-auth"] as const,
  getIdentityTokensTokenAuth: (identityId: string) =>
    [{ identityId }, "identity-tokens-token-auth"] as const,
  // Extends the key above, so invalidating that one refetches every page.
  getIdentityTokensTokenAuthPage: (
    identityId: string,
    pagination: { offset: number; limit: number }
  ) => [...identitiesKeys.getIdentityTokensTokenAuth(identityId), pagination] as const,
  getIdentityProjectMemberships: (identityId: string) =>
    [{ identityId }, "identity-project-memberships"] as const,
  // The membership list is filtered to the viewing org (Membership.scopeOrgId),
  // so a sub-org and its parent must not share this cache entry.
  getIdentityProjectMembershipsForOrg: (orgId: string, identityId: string, params: object = {}) =>
    [...identitiesKeys.getIdentityProjectMemberships(identityId), orgId, params] as const
};

export const useGetOrgIdentityMembershipById = (identityId: string) => {
  return useQuery({
    enabled: Boolean(identityId),
    queryKey: identitiesKeys.getIdentityById(identityId),
    queryFn: async () => {
      const {
        data: { identity }
      } = await apiRequest.get<{ identity: IdentityMembershipOrg }>(
        `/api/v1/identities/${identityId}`
      );
      return identity;
    }
  });
};

export const useSearchOrgIdentityMemberships = (
  dto: TSearchIdentitiesDTO,
  options?: { enabled?: boolean }
) => {
  const { limit, search, offset, orderBy, orderDirection, scope } = dto;
  return useQuery({
    queryKey: identitiesKeys.searchIdentities(dto),
    queryFn: async () => {
      const { data } = await apiRequest.post<{
        identities: IdentityMembershipSearchResult[];
        totalCount: number;
      }>("/api/v2/identities/search", {
        limit,
        offset,
        orderBy,
        orderDirection,
        scope: scope ?? [SearchIdentitiesScope.OrganizationScope],
        search
      });
      return data;
    },
    placeholderData: (previousData) => previousData,
    enabled: options?.enabled ?? true
  });
};

export const useCountOrgIdentityMemberships = (dto: TCountIdentitiesDTO) => {
  const { scope, search } = dto;
  return useQuery({
    queryKey: identitiesKeys.countIdentities(dto),
    queryFn: async () => {
      const { data } = await apiRequest.post<{ counts: TIdentityMembershipCounts }>(
        "/api/v2/identities/search/count",
        { scope, search }
      );
      return data.counts;
    },
    placeholderData: (previousData) => previousData
  });
};

export const identityProjectMembershipsQuery = (
  orgId: string,
  identityId: string,
  params: TListActorProjectMembershipsParams = {}
) =>
  queryOptions({
    enabled: Boolean(identityId),
    queryKey: identitiesKeys.getIdentityProjectMembershipsForOrg(orgId, identityId, params),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        identityMemberships: IdentityProjectMembershipV1[];
        totalCount: number;
      }>(`/api/v1/identities/${identityId}/identity-memberships`, { params });
      return data;
    },
    placeholderData: (prev) => prev
  });

export const useGetIdentityProjectMemberships = (
  identityId: string,
  params: TListActorProjectMembershipsParams = {},
  options: { enabled?: boolean } = {}
) => {
  const { currentOrg } = useOrganization();
  const query = identityProjectMembershipsQuery(currentOrg?.id || "", identityId, params);
  return useQuery({ ...query, enabled: query.enabled && (options.enabled ?? true) });
};

export const useGetIdentityUniversalAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"] &
    Pick<UseQueryOptions<IdentityUniversalAuth>, "retry" | "refetchOnWindowFocus">
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityUniversalAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityUniversalAuth }
      } = await apiRequest.get<{ identityUniversalAuth: IdentityUniversalAuth }>(
        `/api/v1/auth/universal-auth/identities/${identityId}`
      );
      return identityUniversalAuth;
    },
    gcTime: 0,
    staleTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityUniversalAuthClientSecrets = (identityId: string) => {
  return useQuery({
    enabled: Boolean(identityId),
    queryKey: identitiesKeys.getIdentityUniversalAuthClientSecrets(identityId),
    queryFn: async () => {
      const {
        data: { clientSecretData }
      } = await apiRequest.get<{ clientSecretData: ClientSecretData[] }>(
        `/api/v1/auth/universal-auth/identities/${identityId}/client-secrets`
      );
      return clientSecretData;
    }
  });
};

export const useGetIdentityGcpAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityGcpAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityGcpAuth }
      } = await apiRequest.get<{ identityGcpAuth: IdentityGcpAuth }>(
        `/api/v1/auth/gcp-auth/identities/${identityId}`
      );
      return identityGcpAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityAwsAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityAwsAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityAwsAuth }
      } = await apiRequest.get<{ identityAwsAuth: IdentityAwsAuth }>(
        `/api/v1/auth/aws-auth/identities/${identityId}`
      );
      return identityAwsAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityTlsCertAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityTlsCertAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityTlsCertAuth }
      } = await apiRequest.get<{ identityTlsCertAuth: IdentityTlsCertAuth }>(
        `/api/v1/auth/tls-cert-auth/identities/${identityId}`
      );
      return identityTlsCertAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityOciAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityOciAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityOciAuth }
      } = await apiRequest.get<{ identityOciAuth: IdentityOciAuth }>(
        `/api/v1/auth/oci-auth/identities/${identityId}`
      );
      return identityOciAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityAliCloudAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityAliCloudAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityAliCloudAuth }
      } = await apiRequest.get<{ identityAliCloudAuth: IdentityAliCloudAuth }>(
        `/api/v1/auth/alicloud-auth/identities/${identityId}`
      );
      return identityAliCloudAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityAzureAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityAzureAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityAzureAuth }
      } = await apiRequest.get<{ identityAzureAuth: IdentityAzureAuth }>(
        `/api/v1/auth/azure-auth/identities/${identityId}`
      );
      return identityAzureAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityKubernetesAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityKubernetesAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityKubernetesAuth }
      } = await apiRequest.get<{ identityKubernetesAuth: IdentityKubernetesAuth }>(
        `/api/v1/auth/kubernetes-auth/identities/${identityId}`
      );
      return identityKubernetesAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityTokenAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityTokenAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityTokenAuth }
      } = await apiRequest.get<{ identityTokenAuth: IdentityTokenAuth }>(
        `/api/v1/auth/token-auth/identities/${identityId}`
      );
      return identityTokenAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityLdapAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityLdapAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityLdapAuth }
      } = await apiRequest.get<{ identityLdapAuth: IdentityLdapAuth }>(
        `/api/v1/auth/ldap-auth/identities/${identityId}`
      );
      return identityLdapAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityTokensTokenAuth = (
  {
    identityId,
    offset = 0,
    limit = 20
  }: {
    identityId: string;
    offset?: number;
    limit?: number;
  },
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityTokensTokenAuthPage(identityId, { offset, limit }),
    queryFn: async () => {
      const { data } = await apiRequest.get<{ tokens: IdentityAccessToken[]; totalCount: number }>(
        `/api/v1/auth/token-auth/identities/${identityId}/tokens`,
        { params: { offset, limit } }
      );
      return data;
    },
    staleTime: 0,
    gcTime: 0,
    placeholderData: keepPreviousData,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityOidcAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityOidcAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityOidcAuth }
      } = await apiRequest.get<{ identityOidcAuth: IdentityOidcAuth }>(
        `/api/v1/auth/oidc-auth/identities/${identityId}`
      );
      return identityOidcAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentityJwtAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentityJwtAuth(identityId),
    queryFn: async () => {
      const {
        data: { identityJwtAuth }
      } = await apiRequest.get<{ identityJwtAuth: IdentityJwtAuth }>(
        `/api/v1/auth/jwt-auth/identities/${identityId}`
      );

      return identityJwtAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};

export const useGetIdentitySpiffeAuth = (
  identityId: string,
  options?: TReactQueryOptions["options"]
) => {
  return useQuery({
    queryKey: identitiesKeys.getIdentitySpiffeAuth(identityId),
    queryFn: async () => {
      const {
        data: { identitySpiffeAuth }
      } = await apiRequest.get<{ identitySpiffeAuth: IdentitySpiffeAuth }>(
        `/api/v1/auth/spiffe-auth/identities/${identityId}`
      );

      return identitySpiffeAuth;
    },
    staleTime: 0,
    gcTime: 0,
    ...options,
    enabled: Boolean(identityId) && (options?.enabled ?? true)
  });
};
