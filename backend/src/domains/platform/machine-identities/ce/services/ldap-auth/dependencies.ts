import { TActorContext } from "@app/domains/lib/actor-context";

import { Identity } from "../../models/identity";
import { LdapAuth, TLdapAllowedField, TLdapAuthRecord, TLdapUser } from "../../models/ldap-auth";
import { TLockoutPolicyRecord } from "../../models/lockout-policy";
import type {
  TAuthMethodStore,
  TIdentityLdapTlsOptions,
  TIssuedAccessToken,
  TLoginClient,
  TTemplateLinkedConfigStore
} from "../dependencies";

export type TLdapAuthStore = TAuthMethodStore<LdapAuth>;

// An LDAP template edit writes only the fields it patched.
export type TLdapTemplatePatch = Partial<
  Pick<TLdapAuthRecord, "url" | "searchBase" | "encryptedBindDN" | "encryptedBindPass" | "encryptedLdapCaCertificate">
>;

export type TLdapTemplateLinkStore = TTemplateLinkedConfigStore<TLdapTemplatePatch>;

// The options passport-ldapauth binds and searches with, the URL already pinned to a checked address.
export type TLdapBindServer = {
  url: string;
  bindDN: string;
  bindCredentials: string;
  searchBase: string;
  searchFilter: string;
  tlsOptions?: TIdentityLdapTlsOptions;
};

// Binds as the service account, finds the user and checks their password. A wrong password or unknown user rejects
// with an AuthenticationRefusedError (or an error carrying status 401); anything else is the server's own error.
export type TLdapAuthenticate = (server: TLdapBindServer) => Promise<TLdapUser>;

export type TLdapAuthSettingsInput = TLockoutPolicyRecord & {
  templateId?: string;
  url?: string;
  bindDN?: string;
  bindPass?: string;
  searchBase?: string;
  searchFilter: string;
  ldapCaCertificate?: string;
  allowedFields?: TLdapAllowedField[];
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TLdapAuthUpdateInput = Partial<Omit<TLdapAuthSettingsInput, "ldapCaCertificate">>;

export type TLdapAuthWithOrg = TLdapAuthRecord & { orgId: string };

export type TLdapAuthService = {
  login(input: {
    identityId: string;
    username: string;
    organizationSlug?: string;
    client: TLoginClient;
    authenticate: TLdapAuthenticate;
  }): Promise<TIssuedAccessToken & { identity: Identity; ldapAuth: TLdapAuthRecord; ldapUser: TLdapUser }>;
  attach(input: TLdapAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TLdapAuthWithOrg>;
  update(input: TLdapAuthUpdateInput & { actor: TActorContext; identityId: string }): Promise<TLdapAuthWithOrg>;
  get(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TLdapAuthWithOrg & { bindDN: string; ldapCaCertificate?: string }>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TLdapAuthWithOrg>;
  clearLockouts(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<{ deleted: number; identityId: string; orgId: string }>;
};
