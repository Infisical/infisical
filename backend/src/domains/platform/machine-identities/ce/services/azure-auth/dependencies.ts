import { TActorContext } from "@app/domains/lib/actor-context";

import { AzureAuth, TAzureAuthRecord, TAzureCaller } from "../../models/azure-auth";
import { Identity } from "../../models/identity";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TAzureAuthStore = TAuthMethodStore<AzureAuth>;

export type TAzureIdentityClient = {
  // Verifies the token's signature against the tenant's signing keys, and its audience and issuer. An unknown signing
  // key is a refusal; the JWT library's and the HTTP client's errors pass through, as legacy let them.
  verifyToken(input: { tenantId: string; resource: string; jwt: string }): Promise<TAzureCaller>;
};

export type TAzureAuthSettingsInput = {
  tenantId: string;
  resource: string;
  allowedServicePrincipalIds: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TAzureAuthWithOrg = TAzureAuthRecord & { orgId: string };

export type TAzureAuthService = {
  login(input: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; azureAuth: TAzureAuthRecord }>;
  attach(input: TAzureAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg>;
  update(
    input: Partial<TAzureAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TAzureAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TAzureAuthWithOrg>;
};
