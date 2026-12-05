import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { EmailDomain } from "../models/email-domain";
import { SubOrganization } from "../models/sub-organization";

export type TEmailDomainStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<EmailDomain[]>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<EmailDomain | null>;
  // In any org: only for a caller who acts on the whole instance.
  findById(id: string, options?: TReadOptions): Promise<EmailDomain | null>;
  // Across all orgs, any status.
  listByDomain(domain: string, options?: TReadOptions): Promise<EmailDomain[]>;
  countVerifiedInOrg(orgId: string, options?: TReadOptions): Promise<number>;
  // Reads organizations.authEnforced (User Federation's column) so an enforced org keeps a domain to sign in with.
  isOrgAuthEnforced(orgId: string, options?: TReadOptions): Promise<boolean>;
  // organizations.scimEnabled and authEnforced, both User Federation's columns, for the orgs that exist among these.
  listOrgManagementFlags(
    orgIds: string[],
    options?: TReadOptions
  ): Promise<{ id: string; scimEnabled: boolean; authEnforced: boolean }[]>;
  // Whether any of the orgs has the domain verified.
  isDomainVerifiedByAny(input: { domain: string; orgIds: string[] }, options?: TReadOptions): Promise<boolean>;
  insert(domain: EmailDomain): Promise<EmailDomain>;
  // Writes only status and verifiedAt.
  save(domain: EmailDomain): Promise<EmailDomain>;
  deleteById(id: string): Promise<void>;
};

// Frozen advisory lock (see data-access/email-domain-locks.ts). Only available inside a `run`.
export type TEmailDomainLocks = {
  // One claim at a time across the instance: creates, verifications and the admin console's assignment.
  domainClaim(): Promise<void>;
};

export type TEmailDomainStores = {
  emailDomainStore: TEmailDomainStore;
  emailDomainLocks: TEmailDomainLocks;
  locks: TStoreLocks;
};

export type TSubOrgListQuery = {
  rootOrgId: string;
  // Only sub-orgs the actor is a member of, directly or through a group.
  accessibleTo?: { actorType: ActorType; actorId: string };
  // Case-insensitive match on the name.
  search?: string;
  orderBy?: string;
  orderDirection?: OrderByDirection;
  limit?: number;
  offset?: number;
};

// Read-only. OrganizationStore writes sub-org rows.
export type TSubOrgStore = {
  findInRoot(input: { rootOrgId: string; id: string }, options?: TReadOptions): Promise<SubOrganization | null>;
  findByParentAndSlug(
    input: { parentOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<SubOrganization | null>;
  list(query: TSubOrgListQuery, options?: TReadOptions): Promise<{ subOrgs: SubOrganization[]; totalCount: number }>;
};

// Records come with chunks joined. Null on any failed lookup (no record, no such name, resolver error).
export type TDnsClient = {
  lookupTxt(name: string): Promise<string[] | null>;
};
