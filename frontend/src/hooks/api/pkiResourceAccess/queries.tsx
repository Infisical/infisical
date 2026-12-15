import { useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { PkiResourceType, TMyPkiResourceRoles, TPkiResourceAccessSummary } from "./types";

const RESOURCE_PATH: Record<PkiResourceType, string> = {
  [PkiResourceType.CertificateAuthority]: "ca",
  [PkiResourceType.CertificatePolicy]: "certificate-policies",
  [PkiResourceType.CertificateProfile]: "certificate-profiles"
};

export const pkiResourceAccessKeys = {
  list: (resourceType: PkiResourceType, resourceId: string) =>
    ["pki-resource-access", resourceType, resourceId] as const,
  myRoles: (resourceType: PkiResourceType) => ["pki-resource-access-me", resourceType] as const
};

export const pkiResourceAccessUrl = (resourceType: PkiResourceType, resourceId: string) =>
  `/api/v1/cert-manager/${RESOURCE_PATH[resourceType]}/${resourceId}/access`;

export const useGetPkiResourceAccess = ({
  resourceType,
  resourceId,
  enabled = true
}: {
  resourceType: PkiResourceType;
  resourceId: string;
  enabled?: boolean;
}) =>
  useQuery({
    queryKey: pkiResourceAccessKeys.list(resourceType, resourceId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TPkiResourceAccessSummary>(
        pkiResourceAccessUrl(resourceType, resourceId)
      );
      return data;
    },
    enabled: Boolean(resourceId) && enabled
  });

export const useGetMyPkiResourceRoles = (resourceType: PkiResourceType, enabled = true) =>
  useQuery({
    queryKey: pkiResourceAccessKeys.myRoles(resourceType),
    queryFn: async () => {
      const { data } = await apiRequest.get<TMyPkiResourceRoles>(
        "/api/v1/cert-manager/resource-access/me",
        { params: { resourceType } }
      );
      return data;
    },
    enabled
  });
