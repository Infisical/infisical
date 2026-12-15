import { useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { PkiResourceType, TPkiResourceAccessSummary } from "./types";

const RESOURCE_PATH: Record<PkiResourceType, string> = {
  [PkiResourceType.CertificateAuthority]: "ca",
  [PkiResourceType.CertificatePolicy]: "certificate-policies",
  [PkiResourceType.CertificateProfile]: "certificate-profiles"
};

export const pkiResourceAccessKeys = {
  list: (resourceType: PkiResourceType, resourceId: string) =>
    ["pki-resource-access", resourceType, resourceId] as const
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
