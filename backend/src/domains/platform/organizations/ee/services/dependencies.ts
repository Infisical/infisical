import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { EmailDomain, TEmailDomainRecord } from "../models/email-domain";

// A page of every org's domains, each with its org's name, for the instance admin.
export type TEmailDomainPage = {
  emailDomains: (TEmailDomainRecord & { orgName: string | null })[];
  total: number;
};

export type TEmailDomainPageQuery = { offset: number; limit: number; searchTerm?: string };

export type TEmailDomainStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<EmailDomain[]>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<EmailDomain | null>;
  // In any org: only for a caller who acts on the whole instance.
  findById(id: string, options?: TReadOptions): Promise<EmailDomain | null>;
  // Across all orgs, any status.
  listByDomain(domain: string, options?: TReadOptions): Promise<EmailDomain[]>;
  // Every org's domains by name, matched on the domain or the org's name. Only for a caller who acts on the whole
  // instance.
  pageWithOrgNames(query: TEmailDomainPageQuery, options?: TReadOptions): Promise<TEmailDomainPage>;
  countVerifiedInOrg(orgId: string, options?: TReadOptions): Promise<number>;
  // Counts every status, verified or not.
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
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

// Records come with chunks joined. Null on any failed lookup (no record, no such name, resolver error).
export type TDnsClient = {
  lookupTxt(name: string): Promise<string[] | null>;
};
