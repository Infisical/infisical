import { IdentityAuthMethod } from "@app/db/schemas";
import { TMembershipSearchFilter } from "@app/lib/search-resource/membership-search";

export enum OrgIdentityOrderBy {
  Name = "name",
  Role = "role"
}

// Only the v2 search can sort by last login; the v1 routes keep OrgIdentityOrderBy so they refuse lastLogin at
// validation.
export enum OrgIdentitySearchOrderBy {
  Name = "name",
  Role = "role",
  LastLogin = "lastLogin"
}

export enum SearchIdentitiesScope {
  OrganizationScope = "organization",
  ProjectScope = "project"
}

export type TIdentitySearchFilter = TMembershipSearchFilter;

export type TPage = { limit?: number; offset?: number };

type TIdentityMetadata = { id: string; key: string; value: string };

// An org-scope membership of an identity, as the v1 routes return it. One role per row: the v1 API predates multiple.
export type TOrgIdentityMembership = {
  id: string;
  identityId: string;
  orgId: string;
  role: string;
  roleId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAuthMethod: string | null;
  lastLoginTime: Date | null;
  customRole?: { id: string; name: string; slug: string; permissions: unknown; description: string | null };
  identity: {
    id: string;
    name: string;
    hasDeleteProtection: boolean;
    isDisabled: boolean;
    orgId: string;
    authMethods: IdentityAuthMethod[];
  };
  metadata: TIdentityMetadata[];
};

export type TScopedIdentityRole = {
  id: string;
  role: string;
  customRoleId: string | null;
  customRoleName: string | null;
  customRoleSlug: string | null;
  customRoleDescription?: string | null;
  isTemporary: boolean;
  temporaryMode: string | null;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
  temporaryAccessEndTime: Date | null;
};

// An org or project membership of an identity, as the v2 search returns it.
export type TScopedIdentityMembership = {
  id: string;
  identityId: string;
  scope: SearchIdentitiesScope;
  orgId: string;
  projectId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginTime: Date | null;
  lastLoginAuthMethod: string | null;
  project: { id: string; name: string; slug: string; type: string } | null;
  identity: {
    id: string;
    name: string;
    hasDeleteProtection: boolean;
    isDisabled: boolean;
    orgId: string;
    authMethods: IdentityAuthMethod[];
  };
  roles: TScopedIdentityRole[];
};

export type TScopedIdentityRef = {
  id: string;
  identityId: string;
  scope: SearchIdentitiesScope;
  projectId: string | null;
};

export type TIdentityProjectMembership = {
  id: string;
  identityId: string;
  createdAt: Date;
  updatedAt: Date;
  identity: {
    id: string;
    name: string;
    hasDeleteProtection: boolean;
    isDisabled: boolean;
    authMethods: IdentityAuthMethod[];
  };
  project: { id: string; name: string; type: string };
  roles: Omit<TScopedIdentityRole, "customRoleDescription">[];
};

// Which memberships the v2 search reads: org rows of identities that are not project-owned (a parent org's identity
// invited in included), and project rows of identities a project owns in one of accessibleProjectIds. An org identity
// that is only assigned to a project shows under the org.
export type TScopedIdentitySearch = {
  orgId: string;
  scope: SearchIdentitiesScope[];
  accessibleProjectIds: string[];
  searchFilter?: TIdentitySearchFilter;
};
