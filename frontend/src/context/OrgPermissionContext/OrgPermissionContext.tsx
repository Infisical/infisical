import { useCallback } from "react";
import { createMongoAbility, MongoAbility, RawRuleOf } from "@casl/ability";
import { unpackRules } from "@casl/ability/extra";
import { useSuspenseQuery } from "@tanstack/react-query";

import { conditionsMatcher } from "@app/hooks/api/roles/permission-matcher";
import { fetchUserOrgPermissions, roleQueryKeys } from "@app/hooks/api/roles/queries";
import { useSessionOrganizationId } from "@app/hooks/useSessionOrganizationId";

import { OrgPermissionSet } from "./types";

export const useOrgPermission = () => {
  const organizationId = useSessionOrganizationId();

  const {
    data: { permission, memberships = [] }
  } = useSuspenseQuery({
    queryKey: roleQueryKeys.getUserOrgPermissions({ orgId: organizationId }),
    queryFn: () => fetchUserOrgPermissions({ orgId: organizationId }),
    select: (res) => {
      const rule = unpackRules<RawRuleOf<MongoAbility<OrgPermissionSet>>>(res.permissions);
      const ability = createMongoAbility<OrgPermissionSet>(rule, { conditionsMatcher });
      return { permission: ability, memberships: res.memberships };
    },
    staleTime: Infinity
  });

  const hasOrgRole = useCallback(
    (role: string) =>
      memberships?.some((membership) => membership.roles.some((el) => role === el.role)),
    [memberships]
  );

  return { permission, memberships, hasOrgRole };
};
