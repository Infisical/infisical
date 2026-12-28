import { useSuspenseQuery } from "@tanstack/react-query";

import { fetchOrgSubscription, subscriptionQueryKeys } from "@app/hooks/api/subscriptions/queries";
import { useSessionOrganizationId } from "@app/hooks/useSessionOrganizationId";

export const useSubscription = (refreshCache?: boolean) => {
  const organizationId = useSessionOrganizationId();

  const { data: subscription } = useSuspenseQuery({
    queryKey: subscriptionQueryKeys.getOrgSubsription(organizationId),
    queryFn: () => fetchOrgSubscription(organizationId, refreshCache),
    staleTime: Infinity
  });

  return { subscription };
};
