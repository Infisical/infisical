import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";

import { useOrganization, useServerConfig } from "@app/context";
import { hasV4Preference } from "@app/helpers/v4AppFlag";
import { useV4Flags } from "@app/helpers/v4Flags";
import { isOrgInV4Rollout, v4ExposureOf, v4RolloutBucket } from "@app/helpers/v4Rollout";
import { fetchOrganizationById, organizationKeys } from "@app/hooks/api/organization/queries";

type RolloutOrg = { id: string; rootOrgId?: string | null };

const useV4RolloutFor = (org: RolloutOrg | undefined) => {
  const { config } = useServerConfig();
  const flags = useV4Flags();
  const rolloutOrgId = org ? (org.rootOrgId ?? org.id) : undefined;
  const percentage = config.v4RolloutPercentage ?? 0;
  const isInRollout = rolloutOrgId ? isOrgInV4Rollout(rolloutOrgId, percentage) : false;
  const exposure = rolloutOrgId ? v4ExposureOf(isInRollout, flags.prominentSwitch) : undefined;

  return {
    isInRollout,
    exposure,
    isExposed: exposure !== undefined,
    isProminent: exposure !== undefined && !hasV4Preference(),
    rolloutBucket: rolloutOrgId ? v4RolloutBucket(rolloutOrgId) : undefined,
    rolloutPercentage: percentage
  };
};

export const useV4Rollout = () => {
  const { currentOrg } = useOrganization();
  return { orgId: currentOrg.id, ...useV4RolloutFor(currentOrg) };
};

// Personal settings sit outside the org layout, so they read the session's organization themselves.
export const useSessionV4Rollout = () => {
  const organizationId = useRouteContext({
    from: "/_authenticate",
    select: (el) => el.organizationId
  });
  const { data: org, isPending } = useQuery({
    queryKey: organizationKeys.getOrgById(organizationId ?? ""),
    queryFn: () => fetchOrganizationById(organizationId ?? ""),
    enabled: Boolean(organizationId),
    staleTime: Infinity
  });
  return { ...useV4RolloutFor(org), isPending: Boolean(organizationId) && isPending };
};
