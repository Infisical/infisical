import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { EmailDomain } from "../models/email-domain";
import { SubOrganization } from "../models/sub-organization";

export type TEmailDomainStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<EmailDomain[]>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<EmailDomain | null>;
  // Every org's record of the domain, whatever its status.
  listByDomain(domain: string, options?: TReadOptions): Promise<EmailDomain[]>;
  countVerifiedInOrg(orgId: string, options?: TReadOptions): Promise<number>;
  // organizations.authEnforced is User Federation's column; read here only to keep an enforced org signable into.
  isOrgAuthEnforced(orgId: string, options?: TReadOptions): Promise<boolean>;
  // organizations.scimEnabled and authEnforced, both User Federation's columns, for the orgs that exist among these.
  listOrgManagementFlags(
    orgIds: string[],
    options?: TReadOptions
  ): Promise<{ id: string; scimEnabled: boolean; authEnforced: boolean }[]>;
  // Whether any of the orgs has the domain verified.
  isDomainVerifiedByAny(input: { domain: string; orgIds: string[] }, options?: TReadOptions): Promise<boolean>;
  // Both return the stored row, with the timestamps Postgres set.
  insert(domain: EmailDomain): Promise<EmailDomain>;
  // Writes the status and verifiedAt.
  save(domain: EmailDomain): Promise<EmailDomain>;
  deleteById(id: string): Promise<void>;
};

// Frozen advisory lock (see data-access/email-domain-locks.ts), only on the stores a `run` hands out.
export type TEmailDomainLocks = {
  // Serializes claiming a domain across the instance: creates, verifications and the admin console's assignment.
  domainClaim(): Promise<void>;
};

export type TEmailDomainStores = {
  emailDomainStore: TEmailDomainStore;
  emailDomainLocks: TEmailDomainLocks;
  locks: TStoreLocks;
};

export type TSubOrgListQuery = {
  rootOrgId: string;
  // Only sub-orgs the actor holds a membership in, directly or through a group.
  accessibleTo?: { actorType: ActorType; actorId: string };
  // Name contains this, case-insensitively.
  search?: string;
  orderBy?: string;
  orderDirection?: OrderByDirection;
  limit?: number;
  offset?: number;
};

// Reads sub-org rows of `organizations`. OrganizationStore writes them.
export type TSubOrgStore = {
  findInRoot(input: { rootOrgId: string; id: string }, options?: TReadOptions): Promise<SubOrganization | null>;
  findByParentAndSlug(
    input: { parentOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<SubOrganization | null>;
  list(query: TSubOrgListQuery, options?: TReadOptions): Promise<{ subOrgs: SubOrganization[]; totalCount: number }>;
};

// The TXT records at a name, each joined from its chunks. Null when the lookup failed (no record, no such name,
// resolver error): the caller can't tell those apart and neither can the org admin.
export type TDnsClient = {
  lookupTxt(name: string): Promise<string[] | null>;
};
