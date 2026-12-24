import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { appConnectionKeys } from "../queries";
import {
  TTerraformCloudOrganization,
  TTerraformCloudOrganizationName,
  TTerraformCloudTeam
} from "./types";

const terraformCloudConnectionKeys = {
  all: [...appConnectionKeys.all, "terraform-cloud"] as const,
  listOrganizations: (connectionId: string) =>
    [...terraformCloudConnectionKeys.all, "organizations", connectionId] as const,
  listOrganizationNames: (connectionId: string) =>
    [...terraformCloudConnectionKeys.all, "organization-names", connectionId] as const,
  listTeams: (connectionId: string, organizationName: string) =>
    [...terraformCloudConnectionKeys.all, "teams", connectionId, organizationName] as const
};

export const useTerraformCloudConnectionListOrganizations = (
  connectionId: string,
  options?: Omit<
    UseQueryOptions<
      TTerraformCloudOrganization[],
      unknown,
      TTerraformCloudOrganization[],
      ReturnType<typeof terraformCloudConnectionKeys.listOrganizations>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: terraformCloudConnectionKeys.listOrganizations(connectionId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TTerraformCloudOrganization[]>(
        `/api/v1/app-connections/terraform-cloud/${connectionId}/organizations`
      );

      return data;
    },
    ...options
  });
};

export const useTerraformCloudConnectionListOrganizationNames = (
  connectionId: string,
  options?: Omit<
    UseQueryOptions<
      TTerraformCloudOrganizationName[],
      unknown,
      TTerraformCloudOrganizationName[],
      ReturnType<typeof terraformCloudConnectionKeys.listOrganizationNames>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: terraformCloudConnectionKeys.listOrganizationNames(connectionId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TTerraformCloudOrganizationName[]>(
        `/api/v1/app-connections/terraform-cloud/${connectionId}/organizations/names`
      );

      return data;
    },
    ...options
  });
};

export const useTerraformCloudConnectionListTeams = (
  connectionId: string,
  organizationName: string,
  options?: Omit<
    UseQueryOptions<
      TTerraformCloudTeam[],
      unknown,
      TTerraformCloudTeam[],
      ReturnType<typeof terraformCloudConnectionKeys.listTeams>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: terraformCloudConnectionKeys.listTeams(connectionId, organizationName),
    queryFn: async () => {
      const { data } = await apiRequest.get<TTerraformCloudTeam[]>(
        `/api/v1/app-connections/terraform-cloud/${connectionId}/organizations/${encodeURIComponent(organizationName)}/teams`
      );

      return data;
    },
    ...options
  });
};
