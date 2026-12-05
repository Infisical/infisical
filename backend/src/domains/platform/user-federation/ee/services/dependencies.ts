import type { ConnectionOptions } from "node:tls";

import type { Client, ClientMetadata, Issuer } from "openid-client";

import { TGroups, TOidcConfigs } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import { TGroupRef } from "@app/domains/platform/access-control/ce/module";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { TExternalGroupRoleMappingStore } from "../../ce/services/dependencies";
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
  // The given orgs whose config is active.
  listActiveOrgIds(orgIds: string[], options?: TReadOptions): Promise<string[]>;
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
  listActiveOrgIds(orgIds: string[], options?: TReadOptions): Promise<string[]>;
  insert(config: OidcConfig): Promise<OidcConfig>;
  saveConfiguration(config: OidcConfig): Promise<OidcConfig | null>;
  saveLastUsed(config: OidcConfig): Promise<void>;
  delete(id: string): Promise<OidcConfig | null>;
};

export type TLdapConfigStore = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<LdapConfig | null>;
  findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<LdapConfig | null>;
  listActiveOrgIds(orgIds: string[], options?: TReadOptions): Promise<string[]>;
  // Another org's config reads as missing.
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<LdapConfig | null>;
  insert(config: LdapConfig): Promise<LdapConfig>;
  saveConfiguration(config: LdapConfig): Promise<LdapConfig | null>;
  saveLastUsed(config: LdapConfig): Promise<void>;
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

// A user's org membership as SCIM shows it, with the identifier the org's identity provider knows them by: the
// externalId of their newest alias of the org's SSO type, or null without one.
export type TScimMember = {
  membershipId: string;
  userId: string;
  externalId: string | null;
  username: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

// An org membership a SCIM request names, by its id or its user.
export type TScimOrgMembership = {
  membershipId: string;
  userId: string;
  isInvited: boolean;
  isActive: boolean;
  firstName: string | null;
  lastName: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// A group member as SCIM lists it: the member's org membership id and names.
export type TScimGroupMember = { orgMembershipId: string; firstName: string | null; lastName: string | null };

export type TScimMemberQuery = { orgId: string; aliasType: UserAliasType; filter?: string };

export type TScimGroupQuery = { orgId: string; name?: string; id?: string };

// What SCIM reads about the people and groups of an org. The tables belong to Access Control and User Accounts; this
// is a declared cross-domain read (see ../../AGENTS.md) until they expose these reads.
export type TScimDirectoryStore = {
  // A root org's non-ghost user members matching the SCIM filter, ordered by membership id. The filter must parse.
  listMembers(
    query: TScimMemberQuery & { offset?: number; limit?: number },
    options?: TReadOptions
  ): Promise<TScimMember[]>;
  countMembers(query: TScimMemberQuery, options?: TReadOptions): Promise<number>;
  findMember(
    input: { orgId: string; aliasType: UserAliasType; membershipId: string },
    options?: TReadOptions
  ): Promise<TScimMember | null>;
  // The user's own org membership (not through a group).
  findUserMembership(
    input: { orgId: string; userId: string },
    options?: TReadOptions
  ): Promise<TScimOrgMembership | null>;
  // The org's own groups, ordered by id so pages neither skip nor repeat.
  listGroups(query: TScimGroupQuery & { offset: number; limit: number }, options?: TReadOptions): Promise<TGroups[]>;
  countGroups(query: TScimGroupQuery, options?: TReadOptions): Promise<number>;
  findGroup(input: { orgId: string; groupId: string }, options?: TReadOptions): Promise<TGroups | null>;
  findGroupByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<TGroups | null>;
  // Members of the group, pending ones included, who hold a membership in the org, which must hold the group.
  listGroupMembersInOrg(input: { groupId: string; orgId: string }, options?: TReadOptions): Promise<TScimGroupMember[]>;
  // Every user in the group, pending ones included.
  listGroupUserIds(groupId: string, options?: TReadOptions): Promise<string[]>;
  // The org's user memberships among these ids. Ids are passed to the database as given.
  listOrgMemberships(
    input: { orgId: string; membershipIds: string[] },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]>;
  listOrgMembershipsOfUsers(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]>;
  // The org memberships of the group's non-ghost users who are members of the group's org, pending ones included.
  listGroupOrgMemberships(
    input: { orgId: string; groupId: string },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]>;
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
  scimDirectoryStore: TScimDirectoryStore;
  externalGroupRoleMappingStore: TExternalGroupRoleMappingStore;
  locks: TStoreLocks;
};

// What reaches an LDAP server: where it is, the service account the sign-in searches with, and the TLS material.
export type TLdapServer = {
  url: string;
  bindDN: string;
  bindPass: string;
  caCert?: string;
  clientCertificate?: string;
  clientKeyCertificate?: string;
};

export type TLdapTlsOptions = Pick<ConnectionOptions, "ca" | "cert" | "key" | "servername" | "checkServerIdentity">;

export type TLdapGroup = { dn: string; cn: string };

export type TLdapClient = {
  // Refuses a URL with credentials in it or one resolving to an internal address, unless the instance allows them,
  // with a RuleViolationError. A host that does not resolve rejects with the resolver's error.
  assertUrlAllowed(url: string): Promise<void>;
  // True when the service account binds. A host that does not resolve is false; a URL the instance refuses to
  // connect to, or TLS material that does not parse, is a RuleViolationError.
  testConnection(server: TLdapServer): Promise<boolean>;
  // Every group under `base` matching `filter`, as its DN and CN. Rejects with the server's own error, or a RuleViolationError for a refused address.
  searchGroups(server: TLdapServer, query: { filter: string; base: string }): Promise<TLdapGroup[]>;
  // Whether the string parses as an LDAP search filter.
  isValidFilter(filter: string): boolean;
  // The TLS options for the PEM material on the server, or undefined when it has none.
  buildTlsOptions(
    server: Pick<TLdapServer, "url" | "caCert" | "clientCertificate" | "clientKeyCertificate">
  ): TLdapTlsOptions | undefined;
  // The URL with its host replaced by an address that was checked, so a DNS answer that changes before the
  // connection cannot send it somewhere internal. Hand the result to the LDAP library instead of the saved URL.
  pinTarget(
    url: string,
    tlsOptions: TLdapTlsOptions | undefined
  ): Promise<{ url: string; tlsOptions: TLdapTlsOptions | undefined }>;
};

// Everything that calls an identity provider on an admin's behalf goes through an issuer or client from here, so
// every request is checked against internal addresses when it is made, not only when the config is saved.
export type TOidcClient = {
  // Refuses a URL with credentials in it or one resolving to an internal address, unless the instance allows them,
  // with a RuleViolationError. A host that does not resolve rejects with the resolver's error.
  assertUrlAllowed(url: string): Promise<void>;
  // Fetches the provider's discovery document. `discoveryUrl` may name the document or its base.
  discoverIssuer(discoveryUrl: string): Promise<Issuer>;
  // Checks the endpoints the issuer names (keys, token, user info) and makes its later requests checked.
  secureIssuer(issuer: Issuer): Promise<void>;
  createClient(issuer: Issuer, metadata: ClientMetadata): Client;
};

// What the OIDC config says about the issuer whose tokens an application may exchange.
export type TSubjectTokenIssuer = Pick<
  TOidcConfigs,
  "orgId" | "jwtSignatureAlgorithm" | "configurationType" | "discoveryURL" | "issuer" | "jwksUri"
>;

export type TSubjectTokenClient = {
  // The token's subject and issuer once its signature, issuer, audience and expiry check out against the keys the
  // issuer publishes. A token that fails is an AuthenticationRefusedError; a provider or configuration that cannot be
  // used is an ExternalSystemError.
  verify(input: {
    issuerConfig: TSubjectTokenIssuer;
    subjectToken: string;
    expectedAudience: string;
  }): Promise<{ subject: string; issuer: string }>;
};

export type TGithubTeamMember = {
  login: string;
  databaseId: number | null;
};

export type TGithubTeam = {
  slug: string;
  name: string;
  description: string | null;
  members: TGithubTeamMember[];
};

export type TGithubOrganizationInfo = {
  id: number;
  login: string;
  name: string;
  publicRepos: number;
  privateRepos: number;
};

export type TGithubUserTeams = {
  // The GitHub login of the token's owner.
  login: string;
  teams: { name: string; description: string | null }[];
};

export type TGithubAccess = { accessToken: string; organizationName: string };

// None of these keeps the token. A refused token, missing scope or missing organization is a RuleViolationError
// that says which; an error GitHub raised that the method does not translate rejects as it came.
export type TGithubClient = {
  // Checks that the token (none reads what GitHub shows without one) can read the organization and that the name
  // matches the one GitHub returns.
  assertOrganizationReadable(input: { accessToken?: string | null; organizationName: string }): Promise<void>;
  // Checks a token already stored for the organization still works.
  assertStoredTokenUsable(input: TGithubAccess): Promise<void>;
  // The checks an admin entering a token needs, with the organization's details.
  validateToken(input: TGithubAccess): Promise<TGithubOrganizationInfo>;
  // Every team of the organization with every member, following GitHub's cursors on both lists.
  listTeams(input: TGithubAccess): Promise<TGithubTeam[]>;
  // The teams of the organization the token's owner belongs to. Rejects when the owner is not a member.
  listUserTeams(input: TGithubAccess): Promise<TGithubUserTeams>;
};

export enum SsoConfigChange {
  Create = "create",
  Update = "update",
  Delete = "delete"
}

export type TSsoConfigMetrics = {
  recordConfigChange(input: { provider: SsoProvider; action: SsoConfigChange; orgId: string }): void;
};

// An SSO config may only be added once the org owns a verified email domain, and SSO sign-in admits only addresses
// on the org's verified domains (Organizations' EE email domains).
export type TVerifiedEmailDomains = {
  hasVerifiedDomain(orgId: string): Promise<boolean>;
  isEmailDomainOwnedBy(input: { email: string; orgId: string }): Promise<boolean>;
  // The org that verified the domain, or null when no org has.
  findVerifiedDomainOrgId(domain: string): Promise<string | null>;
};

export type TUserGroupChange = {
  group: TGroupRef & { slug: string };
  userIds: string[];
  // Refuse users already in the group (add) or not in it (remove). Otherwise they are left out.
  strict: boolean;
};

// User Accounts EE's user group writes, which SSO group sync runs through on its own transaction. Declared here
// because a domain reaches another only through its ce/module.
export type TUserGroupMemberships = {
  // The root of a group's org. Read it before opening the transaction.
  resolveRootOrgId(orgId: string): Promise<string>;
  within(tx: TTransaction): {
    // Returns the users added.
    addUsers(input: TUserGroupChange): Promise<{ id: string }[]>;
    // Returns the users removed.
    removeUsers(input: TUserGroupChange): Promise<{ id: string }[]>;
  };
};

// Whether the instance's SMTP server answers; an active OIDC config sends mail to members it provisions.
export type TSmtpHealth = {
  verify(): Promise<boolean>;
};
