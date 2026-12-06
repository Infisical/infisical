import { TActorContext } from "@app/domains/lib/actor-context";

import { AliCloudAuth, TAliCloudAuthRecord, TAliCloudCaller } from "../../models/alicloud-auth";
import { Identity } from "../../models/identity";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TAliCloudAuthStore = TAuthMethodStore<AliCloudAuth>;

// The query parameters of a GetCallerIdentity request the caller signed with its RAM credentials.
export type TAliCloudSignedRequest = {
  Action: string;
  Format: string;
  Version: string;
  AccessKeyId: string;
  SignatureMethod: string;
  Timestamp: string;
  SignatureVersion: string;
  SignatureNonce: string;
  Signature: string;
};

export type TAliCloudStsClient = {
  // Replays the signed request to Alibaba Cloud STS. STS and HTTP client errors pass through, as legacy let them.
  getCallerIdentity(input: { identityId: string; signedRequest: TAliCloudSignedRequest }): Promise<TAliCloudCaller>;
};

export type TAliCloudAuthSettingsInput = {
  allowedArns: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TAliCloudAuthWithOrg = TAliCloudAuthRecord & { orgId: string };

export type TAliCloudAuthService = {
  login(
    input: TAliCloudSignedRequest & { identityId: string; organizationSlug?: string; client: TLoginClient }
  ): Promise<TIssuedAccessToken & { identity: Identity; aliCloudAuth: TAliCloudAuthRecord }>;
  attach(
    input: TAliCloudAuthSettingsInput & { actor: TActorContext; identityId: string }
  ): Promise<TAliCloudAuthWithOrg>;
  // allowedArns is always written; the policy fields left out keep their values.
  update(
    input: Partial<Omit<TAliCloudAuthSettingsInput, "allowedArns">> &
      Pick<TAliCloudAuthSettingsInput, "allowedArns"> & { actor: TActorContext; identityId: string }
  ): Promise<TAliCloudAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TAliCloudAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TAliCloudAuthWithOrg>;
};
