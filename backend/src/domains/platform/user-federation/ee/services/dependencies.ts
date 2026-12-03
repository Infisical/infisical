import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { GithubOrgSyncConfig } from "../models/github-org-sync-config";
import { LdapConfig } from "../models/ldap-config";
import { LdapGroupMap } from "../models/ldap-group-map";
import { OidcConfig } from "../models/oidc-config";
import { SamlConfig } from "../models/saml-config";
import { ScimEvent } from "../models/scim-event";
import { ScimToken } from "../models/scim-token";

// Each provider's config is one row per org (orgId is unique). insert refuses a second one with StateConflictError.
export type TSamlConfigStore = {
  findById(id: string, options?: TReadOptions): Promise<SamlConfig | null>;
  findByOrgId(orgId: string, options?: TReadOptions): Promise<SamlConfig | null>;
  findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<SamlConfig | null>;
  insert(config: SamlConfig): Promise<SamlConfig>;
  // Everything an admin sets, and lastUsed only when the change reset it: sign-ins write lastUsed concurrently. Null
  // when the config was deleted meanwhile.
  saveConfiguration(config: SamlConfig): Promise<SamlConfig | null>;
  saveLastUsed(config: SamlConfig): Promise<void>;
  delete(id: string): Promise<SamlConfig | null>;
};

export type TOidcConfigStore = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<OidcConfig | null>;
  findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<OidcConfig | null>;
  insert(config: OidcConfig): Promise<OidcConfig>;
  saveConfiguration(config: OidcConfig): Promise<OidcConfig | null>;
  saveLastUsed(config: OidcConfig): Promise<void>;
  delete(id: string): Promise<OidcConfig | null>;
};

export type TLdapConfigStore = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<LdapConfig | null>;
  findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<LdapConfig | null>;
  // Another org's config reads as missing.
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<LdapConfig | null>;
  insert(config: LdapConfig): Promise<LdapConfig>;
  saveConfiguration(config: LdapConfig): Promise<LdapConfig | null>;
  delete(id: string): Promise<LdapConfig | null>;
};

// A map with the Infisical group it puts members in, for listing.
export type TLdapGroupMapWithGroup = {
  id: string;
  ldapConfigId: string;
  ldapGroupCN: string;
  group: { id: string; name: string; slug: string };
};

export type TLdapGroupMapStore = {
  listByConfigId(ldapConfigId: string, options?: TReadOptions): Promise<LdapGroupMap[]>;
  listWithGroupsByConfigId(ldapConfigId: string, options?: TReadOptions): Promise<TLdapGroupMapWithGroup[]>;
  // Null when the config already maps that CN to that group.
  insert(map: LdapGroupMap): Promise<LdapGroupMap | null>;
  delete(input: { ldapConfigId: string; id: string }): Promise<LdapGroupMap | null>;
};

// A token about to expire, with what its notice needs: the org's name and its admins' emails.
export type TExpiringScimToken = {
  id: string;
  ttlDays: number;
  description: string;
  orgId: string;
  createdAt: Date;
  orgName: string;
  adminEmails: string[];
};

export type TScimTokenStore = {
  // Null for an id that isn't a UUID, since token ids come from the caller.
  findById(id: string, options?: TReadOptions): Promise<ScimToken | null>;
  listByOrgId(orgId: string, options?: TReadOptions): Promise<ScimToken[]>;
  // Expiring within a week, not yet notified, with at least one accepted admin. A page, in no stable order.
  listExpiring(page: { limit: number; offset: number }, options?: TReadOptions): Promise<TExpiringScimToken[]>;
  insert(token: ScimToken): Promise<ScimToken>;
  markExpiryNotified(ids: string[]): Promise<void>;
  delete(id: string): Promise<ScimToken | null>;
};

export type TScimEventStore = {
  insert(event: ScimEvent): Promise<ScimEvent>;
  // Newest first, from `since` up to now. The admin reads events right after SCIM writes them, and legacy read the
  // primary, so the caller always says where to read.
  listSince(
    query: { orgId: string; since: Date; limit: number; offset: number },
    options: TReadOptions
  ): Promise<ScimEvent[]>;
};

export type TGithubOrgSyncConfigStore = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<GithubOrgSyncConfig | null>;
  // A second config for the org is refused with RuleViolationError, as the legacy pre-check answered.
  insert(config: GithubOrgSyncConfig): Promise<GithubOrgSyncConfig>;
  saveConfiguration(config: GithubOrgSyncConfig): Promise<GithubOrgSyncConfig | null>;
  delete(id: string): Promise<GithubOrgSyncConfig | null>;
};

// Remembers SAML assertions already used to sign in, until they expire, so a captured response can't sign in again.
export type TSamlAssertionReplayCache = {
  // claimed is false when the assertion was used before. The hash identifies it in logs without revealing it.
  claim(input: {
    samlConfigId: string;
    assertionId: string;
    ttlSeconds: number;
  }): Promise<{ claimed: boolean; assertionIdHash: string }>;
};

// Frozen keys legacy SCIM still takes; see data-access/scim-group-locks.ts.
export type TScimGroupLocks = {
  // Serializes changes to one group's members and name, until the transaction ends.
  lockGroup(groupId: string): Promise<void>;
};

export type TUserFederationEeStores = {
  samlConfigStore: TSamlConfigStore;
  oidcConfigStore: TOidcConfigStore;
  ldapConfigStore: TLdapConfigStore;
  ldapGroupMapStore: TLdapGroupMapStore;
  scimTokenStore: TScimTokenStore;
  scimEventStore: TScimEventStore;
  githubOrgSyncConfigStore: TGithubOrgSyncConfigStore;
  scimGroupLocks: TScimGroupLocks;
  locks: TStoreLocks;
};
