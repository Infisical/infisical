import { TActorContext } from "@app/domains/lib/actor-context";

import { TAccessTokenRecord } from "../../models/access-token";
import { Identity } from "../../models/identity";
import { TokenAuth, TTokenAuthRecord } from "../../models/token-auth";
import type { TAuthMethodStore } from "../dependencies";

export type TTokenAuthStore = TAuthMethodStore<TokenAuth>;

export type TTokenAuthSettingsInput = {
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
};

export type TTokenAuthWithOrg = TTokenAuthRecord & { orgId: string };

// A persisted Token Auth token and the identity it belongs to, as the token routes audit it.
export type TTokenAuthTokenWithIdentity = {
  token: TAccessTokenRecord;
  identity: Identity;
  orgId: string;
};

export type TTokenAuthService = {
  attach(input: TTokenAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg>;
  update(
    input: Partial<TTokenAuthSettingsInput> & { actor: TActorContext; identityId: string }
  ): Promise<TTokenAuthWithOrg>;
  get(input: { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg>;
  revoke(input: { actor: TActorContext; identityId: string }): Promise<TTokenAuthWithOrg>;
  createToken(input: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    organizationSlug?: string;
  }): Promise<{ accessToken: string; token: TAccessTokenRecord; tokenAuth: TTokenAuthRecord; identity: Identity }>;
  listTokens(input: {
    actor: TActorContext;
    identityId: string;
    offset: number;
    limit: number;
  }): Promise<{ tokens: TAccessTokenRecord[]; totalCount: number; orgId: string }>;
  getToken(input: { actor: TActorContext; tokenId: string }): Promise<TTokenAuthTokenWithIdentity>;
  updateToken(input: { actor: TActorContext; tokenId: string; name?: string }): Promise<TTokenAuthTokenWithIdentity>;
  revokeToken(input: { actor: TActorContext; tokenId: string }): Promise<TTokenAuthTokenWithIdentity>;
};
