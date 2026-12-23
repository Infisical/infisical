import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { oidcConfigKeys } from "@app/hooks/api/oidcConfig/queries";
import { organizationKeys } from "@app/hooks/api/organization/queries";
import { ssoConfigKeys } from "@app/hooks/api/ssoConfig/queries";

import { ldapConfigKeys } from "./queries";

export const useCreateLDAPConfig = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      isActive,
      url,
      bindDN,
      bindPass,
      uniqueUserAttribute,
      searchBase,
      searchFilter,
      groupSearchBase,
      groupSearchFilter,
      caCert,
      clientCertificate,
      clientKeyCertificate
    }: {
      organizationId: string;
      isActive: boolean;
      url: string;
      bindDN: string;
      bindPass: string;
      uniqueUserAttribute: string;
      searchBase: string;
      searchFilter: string;
      groupSearchBase: string;
      groupSearchFilter: string;
      caCert?: string;
      clientCertificate?: string;
      clientKeyCertificate?: string;
    }) => {
      const { data } = await apiRequest.post("/api/v1/sso/ldap/config", {
        isActive,
        url,
        bindDN,
        bindPass,
        uniqueUserAttribute,
        searchBase,
        searchFilter,
        groupSearchBase,
        groupSearchFilter,
        caCert,
        clientCertificate,
        clientKeyCertificate
      });

      return data;
    },
    onSuccess(_, dto) {
      queryClient.invalidateQueries({ queryKey: ldapConfigKeys.getLDAPConfig(dto.organizationId) });
      queryClient.invalidateQueries({ queryKey: oidcConfigKeys.getOIDCConfig(dto.organizationId) });
      queryClient.invalidateQueries({ queryKey: ssoConfigKeys.getSSOConfig(dto.organizationId) });
    }
  });
};

export const useUpdateLDAPConfig = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      isActive,
      url,
      bindDN,
      bindPass,
      uniqueUserAttribute,
      searchBase,
      searchFilter,
      groupSearchBase,
      groupSearchFilter,
      caCert,
      clientCertificate,
      clientKeyCertificate
    }: {
      organizationId: string;
      isActive?: boolean;
      url?: string;
      bindDN?: string;
      bindPass?: string;
      uniqueUserAttribute?: string;
      searchBase?: string;
      searchFilter?: string;
      groupSearchBase?: string;
      groupSearchFilter?: string;
      caCert?: string;
      clientCertificate?: string;
      clientKeyCertificate?: string;
    }) => {
      const { data } = await apiRequest.patch("/api/v1/sso/ldap/config", {
        isActive,
        url,
        bindDN,
        bindPass,
        uniqueUserAttribute,
        searchBase,
        searchFilter,
        groupSearchBase,
        groupSearchFilter,
        caCert,
        clientCertificate,
        clientKeyCertificate
      });

      return data;
    },
    onSuccess(_, dto) {
      queryClient.invalidateQueries({ queryKey: ldapConfigKeys.getLDAPConfig(dto.organizationId) });
      queryClient.invalidateQueries({ queryKey: oidcConfigKeys.getOIDCConfig(dto.organizationId) });
      queryClient.invalidateQueries({ queryKey: ssoConfigKeys.getSSOConfig(dto.organizationId) });
      queryClient.invalidateQueries({ queryKey: organizationKeys.getUserOrganizations });
    }
  });
};

export const useDeleteLDAPConfig = () => {
  const queryClient = useQueryClient();
  return useMutation<{ id: string }, object, { organizationId: string }>({
    mutationFn: async () => {
      const { data } = await apiRequest.delete<{ id: string }>("/api/v1/sso/ldap/config");
      return data;
    },
    onSuccess({ id }, { organizationId }) {
      queryClient.invalidateQueries({ queryKey: ldapConfigKeys.getLDAPConfig(organizationId) });
      queryClient.removeQueries({ queryKey: ldapConfigKeys.getLDAPGroupMaps(id) });
      queryClient.invalidateQueries({ queryKey: organizationKeys.getUserOrganizations });
    }
  });
};

export const useCreateLDAPGroupMapping = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      ldapConfigId,
      ldapGroupCN,
      groupSlug
    }: {
      ldapConfigId: string;
      ldapGroupCN: string;
      groupSlug: string;
    }) => {
      const { data } = await apiRequest.post(`/api/v1/sso/ldap/config/${ldapConfigId}/group-maps`, {
        ldapGroupCN,
        groupSlug
      });
      return data;
    },
    onSuccess(_, { ldapConfigId }) {
      queryClient.invalidateQueries({ queryKey: ldapConfigKeys.getLDAPGroupMaps(ldapConfigId) });
    }
  });
};

export const useDeleteLDAPGroupMapping = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      ldapConfigId,
      ldapGroupMapId
    }: {
      ldapConfigId: string;
      ldapGroupMapId: string;
    }) => {
      const { data } = await apiRequest.delete(
        `/api/v1/sso/ldap/config/${ldapConfigId}/group-maps/${ldapGroupMapId}`
      );
      return data;
    },
    onSuccess(_, { ldapConfigId }) {
      queryClient.invalidateQueries({ queryKey: ldapConfigKeys.getLDAPGroupMaps(ldapConfigId) });
    }
  });
};

export const useTestLDAPConnection = () => {
  return useMutation({
    mutationFn: async ({
      url,
      bindDN,
      bindPass,
      caCert,
      clientCertificate,
      clientKeyCertificate
    }: {
      url: string;
      bindDN: string;
      bindPass: string;
      caCert: string;
      clientCertificate?: string;
      clientKeyCertificate?: string;
    }) => {
      const { data } = await apiRequest.post<boolean>("/api/v1/sso/ldap/config/test-connection", {
        url,
        bindDN,
        bindPass,
        caCert,
        clientCertificate,
        clientKeyCertificate
      });
      return data;
    }
  });
};
