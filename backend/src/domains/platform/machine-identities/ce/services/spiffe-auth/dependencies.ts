import { TActorContext } from "@app/domains/lib/actor-context";

import { Identity } from "../../models/identity";
import {
  SpiffeAuth,
  TSpiffeAuthRecord,
  TSpiffeTrustBundleDistribution,
  TSpiffeTrustBundleDistributionResponse
} from "../../models/spiffe-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TSpiffeAuthStore = TAuthMethodStore<SpiffeAuth> & {
  // Stores a freshly fetched remote bundle. Not an auth method change: a login caches it outside any transaction.
  updateCachedBundle(input: {
    id: string;
    encryptedCachedBundleJwks: Buffer;
    cachedBundleLastRefreshedAt: Date;
  }): Promise<void>;
};

export type TSpiffeBundleClient = {
  // GET the bundle endpoint, trusting caCert when given. The caller checks the URL against the outbound guard first.
  // Its errors pass through: the refusal echoes their message.
  fetchBundle(input: { endpointUrl: string; caCert?: string }): Promise<string>;
};

export type TSpiffeKidMissCache = {
  // True for the first login of a config in the cooldown that finds no key for its SVID in the cached bundle: that one
  // refetches the bundle. False when the keystore is unavailable, so a login never refetches without a claim.
  claimRefresh(configId: string): Promise<boolean>;
};

export type TSpiffeAuthSettingsInput = {
  trustDomain: string;
  allowedSpiffeIds: string;
  allowedAudiences: string;
  trustBundleDistribution: TSpiffeTrustBundleDistribution;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

// The config as the routes answer it: the trust bundle with its static bundle and endpoint CA cert decrypted.
export type TSpiffeAuthWithOrg = TSpiffeAuthRecord & {
  orgId: string;
  trustBundleDistribution: TSpiffeTrustBundleDistributionResponse;
};

export type TSpiffeAuthService = {
  login(input: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; spiffeAuth: TSpiffeAuthRecord }>;
  attach(input: TSpiffeAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg>;
  update(
    input: Partial<TSpiffeAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TSpiffeAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg>;
  // Refetches a remote bundle now, with the identity Edit permission.
  refreshBundle(input: { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg>;
};
