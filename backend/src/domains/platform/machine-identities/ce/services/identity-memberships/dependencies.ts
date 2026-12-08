import { AccessScopeData, IdentityAuthMethod, TMemberships } from "@app/db/schemas";

import type { TIdentityListingFact, TIdentityMetadata } from "../dependencies";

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

export type TWithLockedAuthMethods<T extends { identity: object }> = T & {
  identity: T["identity"] & { activeLockoutAuthMethods: string[] };
};

// No permission checks: Org and Project Management authorize, then read through these.
export type TIdentityMembershipReads = {
  findIdentityMembership(input: {
    scope: TIdentityMembershipScope;
    identityId: string;
  }): Promise<TIdentityMembershipDetails | null>;
  listAvailableIdentities(input: { scope: TIdentityMembershipScope; rootOrgId: string }): Promise<TAvailableIdentity[]>;
  // What the identity listings filter and sort by: these identities, or every identity the org owns.
  listIdentityFacts(filter: { identityIds: string[] } | { orgId: string }): Promise<TIdentityListingFact[]>;
  // By identity id, in the order the API lists them. Ids that don't exist are left out.
  listIdentityAuthMethods(identityIds: string[]): Promise<Map<string, IdentityAuthMethod[]>>;
  // Adds the auth methods each row's identity is locked out of right now (Universal Auth, LDAP).
  withLockedAuthMethods<T extends { identity: { id: string } }>(rows: T[]): Promise<TWithLockedAuthMethods<T>[]>;
};
