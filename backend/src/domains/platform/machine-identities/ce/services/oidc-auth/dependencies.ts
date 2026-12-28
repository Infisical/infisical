import { TActorContext } from "@app/domains/lib/actor-context";

import { Identity } from "../../models/identity";
import { OidcAuth, TOidcAuthRecord, TOidcTokenClaims } from "../../models/oidc-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient, TTemplateLinkedConfigStore } from "../dependencies";

export type TOidcAuthStore = TAuthMethodStore<OidcAuth>;

// An OIDC template edit rewrites the whole connection.
export type TOidcTemplatePatch = Required<
  Pick<TOidcAuthRecord, "oidcDiscoveryUrl" | "boundIssuer" | "boundAudiences" | "encryptedCaCertificate">
>;

export type TOidcTemplateLinkStore = TTemplateLinkedConfigStore<TOidcTemplatePatch>;

export type TOidcDiscoveryClient = {
  // GET <discoveryUrl>/.well-known/openid-configuration through the SSRF safe request client. Its errors pass through:
  // the login refusal echoes their message.
  fetchDiscoveryDocument(input: { discoveryUrl: string; caCert?: string }): Promise<{ jwks_uri?: string }>;
};

export type TOidcAuthSettingsInput = {
  templateId?: string;
  // Absent when a template supplies them.
  oidcDiscoveryUrl?: string;
  caCert?: string;
  boundIssuer?: string;
  boundAudiences?: string;
  boundClaims: Record<string, string>;
  claimMetadataMapping?: Record<string, string>;
  boundSubject: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TOidcAuthUpdateInput = Partial<Omit<TOidcAuthSettingsInput, "templateId">> & {
  // Undefined keeps the link, null unlinks the template, an ID links it.
  templateId?: string | null;
};

// The config as the routes answer it: the CA cert decrypted, and the linked template's name for the audit log.
export type TOidcAuthWithOrg = TOidcAuthRecord & { orgId: string; caCert: string; templateName?: string };

export type TOidcAuthService = {
  login(input: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; oidcAuth: TOidcAuthRecord; oidcTokenData: TOidcTokenClaims }>;
  attach(input: TOidcAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TOidcAuthWithOrg>;
  update(input: TOidcAuthUpdateInput & { actor: TActorContext; identityId: string }): Promise<TOidcAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TOidcAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TOidcAuthRecord & { orgId: string }>;
};
