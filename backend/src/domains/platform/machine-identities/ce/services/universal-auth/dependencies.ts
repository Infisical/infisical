import { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";

import { ClientSecret, TClientSecretRecord } from "../../models/client-secret";
import { Identity } from "../../models/identity";
import { TLockoutPolicyRecord } from "../../models/lockout-policy";
import { TUniversalAuthRecord, UniversalAuth } from "../../models/universal-auth";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TUniversalAuthStore = TAuthMethodStore<UniversalAuth> & {
  findByClientId(clientId: string, options?: TReadOptions): Promise<UniversalAuth | null>;
};

export type TClientSecretStore = {
  insert(clientSecret: ClientSecret): Promise<ClientSecret>;
  findById(input: { id: string; universalAuthId: string }, options?: TReadOptions): Promise<ClientSecret | null>;
  // Not revoked, whether or not expired or used up, as legacy listed them. prefix narrows the login lookup.
  listActive(input: { universalAuthId: string; prefix?: string }, options?: TReadOptions): Promise<ClientSecret[]>;
  // Not revoked, used up or expired (the cleanup cron's rules), for the plan cap.
  countLive(input: { universalAuthId: string }, options?: TReadOptions): Promise<number>;
  // Writes the revoked flag. The row as stored, null when it is gone.
  update(clientSecret: ClientSecret): Promise<ClientSecret | null>;
  // Counts one use and stamps the last use.
  recordUse(clientSecretId: string): Promise<void>;
  // One batch of revoked, used up or expired secrets, for the cleanup cron. The number deleted.
  deleteExpiredBatch(limit: number): Promise<number>;
};

export type TClientSecretUsageDebounceCache = {
  // True for the first use of the secret in the debounce window: that one writes its usage.
  claim(clientSecretId: string): Promise<boolean>;
};

export type TUniversalAuthSettingsInput = TLockoutPolicyRecord & {
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenPeriod: number;
  accessTokenTrustedIps: { ipAddress: string }[];
  clientSecretTrustedIps: { ipAddress: string }[];
};

export type TUniversalAuthWithOrg = TUniversalAuthRecord & { orgId: string };

export type TUniversalAuthService = {
  login(input: {
    clientId: string;
    clientSecret: string;
    organizationSlug?: string;
    client: TLoginClient & { ipAddress: string };
  }): Promise<
    TIssuedAccessToken & { identity: Identity; universalAuth: TUniversalAuthRecord; clientSecret: TClientSecretRecord }
  >;
  attach(
    input: TUniversalAuthSettingsInput & { actor: TActorContext; identityId: string }
  ): Promise<TUniversalAuthWithOrg>;
  update(
    input: Partial<TUniversalAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TUniversalAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TUniversalAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TUniversalAuthWithOrg>;
  createClientSecret(input: {
    actor: TActorContext;
    identityId: string;
    description: string;
    numUsesLimit: number;
    ttl: number;
  }): Promise<{ clientSecret: string; clientSecretData: TClientSecretRecord; orgId: string }>;
  listClientSecrets(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<{ clientSecrets: TClientSecretRecord[]; orgId: string }>;
  getClientSecret(input: {
    actor: TActorContext;
    identityId: string;
    clientSecretId: string;
  }): Promise<TClientSecretRecord & { identityId: string; orgId: string }>;
  revokeClientSecret(input: {
    actor: TActorContext;
    identityId: string;
    clientSecretId: string;
  }): Promise<TClientSecretRecord & { identityId: string; orgId: string }>;
  clearLockouts(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<{ deleted: number; identityId: string; orgId: string }>;
  // For the External Infisical app connection, which refuses this instance's own client IDs.
  clientIdExists(clientId: string): Promise<boolean>;
  // For the daily cleanup cron. Logs a batch that fails instead of throwing.
  pruneExpiredClientSecrets(): Promise<number>;
};
