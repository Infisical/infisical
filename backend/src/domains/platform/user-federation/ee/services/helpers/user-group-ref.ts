import { TUserGroupChange } from "../dependencies";

export const toUserGroupRef = (
  group: { id: string; orgId: string; slug: string },
  rootOrgId: string
): TUserGroupChange["group"] => ({ id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug });
