import { AccessScopeData, IdentityAuthMethod, TMemberships } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { OrderByDirection } from "@app/lib/types";

import type { TIdentityMetadata, TIdentitySearchFilter, TPage } from "../dependencies";

// An identity's own membership at org or project scope, as Org and Project Management's membership routes list it.
export type TIdentityMembershipScope = AccessScopeData;

export type TIdentityMembershipRole = {
  id: string;
  role: string;
  customRoleSlug: string | null;
  customRoleName: string | null;
  isTemporary: boolean;
  temporaryMode: string | null;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
  temporaryAccessEndTime: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TIdentityMembershipIdentity = {
  id: string;
  name: string;
  hasDeleteProtection: boolean;
  orgId: string;
  projectId: string | null;
  authMethods: IdentityAuthMethod[];
};

export type TIdentityMembershipView = TMemberships & {
  identityId: string;
  identity: TIdentityMembershipIdentity;
  roles: TIdentityMembershipRole[];
};

export type TIdentityMembershipDetails = TMemberships & {
  identity: TIdentityMembershipIdentity & { metadata: TIdentityMetadata[] };
  roles: TIdentityMembershipRole[];
};

export type TAvailableIdentity = { id: string; name: string; hasDeleteProtection: boolean };

// A project's identity membership as the deprecated project identity routes return it.
export type TProjectIdentityMember = {
  id: string;
  identityId: string;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAuthMethod: string | null;
  lastLoginTime: Date | null;
  identity: { id: string; name: string; orgId: string; projectId: string | null; authMethods: IdentityAuthMethod[] };
  project: { id: string; name: string };
  roles: {
    id: string;
    role: string;
    customRoleId: string | null;
    customRoleName: string | null;
    customRoleSlug: string | null;
    isTemporary: boolean;
    temporaryMode: string | null;
    temporaryRange: string | null;
    temporaryAccessStartTime: Date | null;
    temporaryAccessEndTime: Date | null;
  }[];
};

export type TProjectIdentityMemberFilter = {
  projectId: string;
  identityId?: string;
  search?: string;
  orderBy?: "name";
  orderDirection?: OrderByDirection;
};

// Read-only, on the tables the listing store already declares. Every read goes to a replica unless options say otherwise.
export type TIdentityMembershipListingStore = {
  findIdentityMembership(
    input: { scope: TIdentityMembershipScope; identityId: string },
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetails | null>;
  // Project-owned identities included, as their org rows have always been listed here.
  pageIdentityMemberships(
    input: TPage & { scope: TIdentityMembershipScope; searchFilter?: TIdentitySearchFilter },
    options?: TReadOptions
  ): Promise<{ docs: TIdentityMembershipView[]; totalCount: number }>;
  // Org scope: the root org's identities not yet in the sub-org. Project scope: identities with active access to the
  // project's org (their own active row, or none and an active group) not yet in the project.
  listAvailableIdentities(
    input: { scope: TIdentityMembershipScope; rootOrgId: string },
    options?: TReadOptions
  ): Promise<TAvailableIdentity[]>;
  // Without limit, every identity membership of the project.
  listProjectIdentityMembers(
    input: TPage & TProjectIdentityMemberFilter,
    options?: TReadOptions
  ): Promise<TProjectIdentityMember[]>;
  countProjectIdentityMembers(input: { projectId: string; search?: string }, options?: TReadOptions): Promise<number>;
};

export type TWithLockedAuthMethods<T extends { identity: object }> = T & {
  identity: T["identity"] & { activeLockoutAuthMethods: string[] };
};

// No permission checks: Org and Project Management authorize, then read through these.
export type TIdentityMembershipReads = {
  findIdentityMembership(input: {
    scope: TIdentityMembershipScope;
    identityId: string;
  }): Promise<TIdentityMembershipDetails | null>;
  pageIdentityMemberships(
    input: TPage & { scope: TIdentityMembershipScope; name?: string; roles?: string[] }
  ): Promise<{ docs: TIdentityMembershipView[]; totalCount: number }>;
  listAvailableIdentities(input: { scope: TIdentityMembershipScope; rootOrgId: string }): Promise<TAvailableIdentity[]>;
  listProjectIdentityMembers(input: TPage & TProjectIdentityMemberFilter): Promise<TProjectIdentityMember[]>;
  countProjectIdentityMembers(input: { projectId: string; search?: string }): Promise<number>;
  // Adds the auth methods each row's identity is locked out of right now (Universal Auth, LDAP).
  withLockedAuthMethods<T extends { identity: { id: string } }>(rows: T[]): Promise<TWithLockedAuthMethods<T>[]>;
};
