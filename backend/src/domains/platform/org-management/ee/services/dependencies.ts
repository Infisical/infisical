import { TGroupRef } from "@app/domains/platform/access-control/ce/module";

// A user as the group member routes return it.
export type TGroupUserView = {
  id: string;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
};

export type TUserGroupChange = {
  // Its org-access locks are keyed on rootOrgId, and refusals name the slug.
  group: TGroupRef & { slug: string };
  userIds: string[];
  // Refuse users already in the group (add) or not in it (remove). Otherwise they are left out.
  strict: boolean;
};

// User Accounts EE's user group writes (userGroupMembershipService), passed in by domains.ts. Declared here because a
// domain reaches another only through its ce/module.
export type TUserGroupMemberships = {
  // Each in a transaction of its own. Users who have not finished signing up join as pending members.
  addUsers(input: TUserGroupChange): Promise<TGroupUserView[]>;
  removeUsers(input: TUserGroupChange): Promise<TGroupUserView[]>;
};

// User Federation EE's OIDC config (oidcService), passed in by domains.ts.
export type TOidcGroupSync = {
  // The org's active OIDC config syncs group memberships from the identity provider, so they change only there.
  managesGroupMemberships(orgId: string): Promise<boolean>;
};
