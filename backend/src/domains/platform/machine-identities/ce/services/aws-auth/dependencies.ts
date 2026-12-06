import { TActorContext } from "@app/domains/lib/actor-context";

import { AwsAuth, TAwsAuthRecord } from "../../models/aws-auth";
import { Identity } from "../../models/identity";
import type { TAuthMethodStore, TIssuedAccessToken, TLoginClient } from "../dependencies";

export type TAwsAuthStore = TAuthMethodStore<AwsAuth>;

// The caller a signed sts:GetCallerIdentity request proves.
export type TAwsStsCaller = { accountId: string; arn: string; userId: string };

export type TAwsStsClient = {
  // Replays the signed request against STS. A malformed request is the parser's BadRequestError; an STS refusal is
  // the HTTP client's error, as legacy passed both through.
  getCallerIdentity(input: {
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<TAwsStsCaller>;
};

export type TAwsAuthSettingsInput = {
  stsEndpoint: string;
  allowedPrincipalArns: string;
  allowedAccountIds: string;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TAwsAuthWithOrg = TAwsAuthRecord & { orgId: string };

export type TAwsAuthService = {
  login(input: {
    identityId: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
    organizationSlug?: string;
    client: TLoginClient;
  }): Promise<TIssuedAccessToken & { identity: Identity; awsAuth: TAwsAuthRecord }>;
  attach(input: TAwsAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg>;
  update(
    input: Partial<TAwsAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TAwsAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TAwsAuthWithOrg>;
};
