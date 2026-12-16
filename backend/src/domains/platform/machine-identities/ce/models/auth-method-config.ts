import { randomUUID } from "node:crypto";

import { AccessTokenPolicy, TAccessTokenPolicyRecord } from "./access-token-policy";

// The columns every auth method table shares: the identity it belongs to and the access token policy it issues with.
export type TAuthMethodConfigRecord = TAccessTokenPolicyRecord & {
  id: string;
  identityId: string;
  createdAt: Date;
  updatedAt: Date;
  // The row's Postgres xmin as read; null until the row is stored. A save over a row that moved on is refused.
  version: string | null;
};

// What the shared auth method store and its in-memory double need from a method's config model.
export type TAuthMethodConfig<TRecord extends TAuthMethodConfigRecord = TAuthMethodConfigRecord> = {
  readonly id: string;
  readonly identityId: string;
  readonly policy: AccessTokenPolicy;
  readonly version: string | null;
  toJSON(): TRecord;
};

// The shared columns of a config row attached now.
export const newAuthMethodConfigRecord = (
  identityId: string,
  policy: AccessTokenPolicy,
  now: Date = new Date()
): TAuthMethodConfigRecord => ({
  id: randomUUID(),
  identityId,
  ...policy.toJSON(),
  createdAt: now,
  updatedAt: now,
  version: null
});

export const policyOf = (record: TAccessTokenPolicyRecord): AccessTokenPolicy =>
  AccessTokenPolicy.restore({
    accessTokenTTL: record.accessTokenTTL,
    accessTokenMaxTTL: record.accessTokenMaxTTL,
    accessTokenNumUsesLimit: record.accessTokenNumUsesLimit,
    accessTokenPeriod: record.accessTokenPeriod,
    accessTokenTrustedIps: record.accessTokenTrustedIps ?? []
  });
