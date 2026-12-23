import { useMemo } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";

import { fetchOrganizationById, organizationKeys } from "@app/hooks/api/organization/queries";
import { useSessionOrganizationId } from "@app/hooks/useSessionOrganizationId";

export const useOrganization = () => {
  const organizationId = useSessionOrganizationId();

  const { data: currentOrg } = useSuspenseQuery({
    queryKey: organizationKeys.getOrgById(organizationId),
    queryFn: () => fetchOrganizationById(organizationId),
    staleTime: Infinity
  });
  const isSubOrganization = currentOrg.id !== currentOrg.rootOrgId && Boolean(currentOrg.rootOrgId);

  const org = useMemo(
    () => ({
      currentOrg: {
        ...currentOrg,
        parentOrgId: isSubOrganization ? currentOrg?.parentOrgId : null
      },
      isSubOrganization,
      isRootOrganization: !isSubOrganization
    }),
    [currentOrg]
  );

  return org;
};
