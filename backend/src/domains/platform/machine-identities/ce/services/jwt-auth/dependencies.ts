import { TActorContext } from "@app/domains/lib/actor-context";

import { Identity } from "../../models/identity";
import { JwtAuth, JwtConfigurationType, TJwtAuthRecord } from "../../models/jwt-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TJwtAuthStore = TAuthMethodStore<JwtAuth>;

export type TJwtAuthSettingsInput = {
  configurationType: JwtConfigurationType;
  jwksUrl: string;
  jwksCaCert: string;
  publicKeys: string[];
  boundIssuer: string;
  boundAudiences: string;
  boundClaims: Record<string, string>;
  boundSubject: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

// The config as the routes answer it: the CA cert and public keys decrypted.
export type TJwtAuthWithOrg = TJwtAuthRecord & { orgId: string; jwksCaCert: string; publicKeys: string[] };

export type TJwtAuthService = {
  login(input: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; jwtAuth: TJwtAuthRecord }>;
  attach(input: TJwtAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TJwtAuthWithOrg>;
  update(
    input: Partial<TJwtAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TJwtAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TJwtAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TJwtAuthRecord & { orgId: string }>;
};
