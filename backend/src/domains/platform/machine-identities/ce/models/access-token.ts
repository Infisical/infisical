import { randomUUID } from "node:crypto";

export type TAccessTokenRecord = {
  id: string;
  identityId: string;
  authMethod: string;
  // The sub-organization the token was issued for, when the identity logged in to one.
  subOrganizationId: string | null;
  // Token Auth only: the name an admin gave the token.
  name: string | null;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUses: number;
  accessTokenNumUsesLimit: number;
  accessTokenPeriod: number;
  accessTokenLastUsedAt: Date | null;
  accessTokenLastRenewedAt: Date | null;
  isAccessTokenRevoked: boolean;
  identityUAClientSecretId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// One identity access token. Only Token Auth stores a row when it issues one (admins list and name them); every other
// method issues a JWT with an id and no row. Rows of tokens issued before JWTs carried their own claims are still read
// to renew and validate them.
export class AccessToken {
  private constructor(
    readonly id: string,
    readonly identityId: string,
    readonly authMethod: string,
    readonly subOrganizationId: string | null,
    private currentName: string | null,
    readonly accessTokenTTL: number,
    readonly accessTokenMaxTTL: number,
    readonly accessTokenNumUses: number,
    readonly accessTokenNumUsesLimit: number,
    readonly accessTokenPeriod: number,
    readonly accessTokenLastUsedAt: Date | null,
    readonly accessTokenLastRenewedAt: Date | null,
    private revoked: boolean,
    readonly identityUAClientSecretId: string | null,
    readonly createdAt: Date,
    private lastUpdatedAt: Date
  ) {}

  // `accessTokenTTL` is the TTL the token was issued with (already capped), not the configured one.
  static issue(
    input: {
      identityId: string;
      authMethod: string;
      subOrganizationId: string | null;
      accessTokenTTL: number;
      accessTokenMaxTTL: number;
      accessTokenNumUsesLimit: number;
      accessTokenPeriod: number;
      name?: string | null;
    },
    now: Date = new Date()
  ): AccessToken {
    return new AccessToken(
      randomUUID(),
      input.identityId,
      input.authMethod,
      input.subOrganizationId,
      input.name ?? null,
      input.accessTokenTTL,
      input.accessTokenMaxTTL,
      0,
      input.accessTokenNumUsesLimit,
      input.accessTokenPeriod,
      null,
      null,
      false,
      null,
      now,
      now
    );
  }

  static restore(record: TAccessTokenRecord): AccessToken {
    return new AccessToken(
      record.id,
      record.identityId,
      record.authMethod,
      record.subOrganizationId ?? null,
      record.name ?? null,
      Number(record.accessTokenTTL),
      Number(record.accessTokenMaxTTL),
      Number(record.accessTokenNumUses),
      Number(record.accessTokenNumUsesLimit),
      Number(record.accessTokenPeriod),
      record.accessTokenLastUsedAt ?? null,
      record.accessTokenLastRenewedAt ?? null,
      record.isAccessTokenRevoked,
      record.identityUAClientSecretId ?? null,
      record.createdAt,
      record.updatedAt
    );
  }

  get name(): string | null {
    return this.currentName;
  }

  get isRevoked(): boolean {
    return this.revoked;
  }

  get updatedAt(): Date {
    return this.lastUpdatedAt;
  }

  // The org whose scope the token carries: the sub-organization it was issued for, else the identity's own org.
  scopeOrgId(identityOrgId: string): string {
    return this.subOrganizationId || identityOrgId;
  }

  rename(name: string | null, now: Date = new Date()): void {
    this.currentName = name;
    this.lastUpdatedAt = now;
  }

  revoke(now: Date = new Date()): void {
    this.revoked = true;
    this.lastUpdatedAt = now;
  }

  toJSON(): TAccessTokenRecord {
    return {
      id: this.id,
      identityId: this.identityId,
      authMethod: this.authMethod,
      subOrganizationId: this.subOrganizationId,
      name: this.currentName,
      accessTokenTTL: this.accessTokenTTL,
      accessTokenMaxTTL: this.accessTokenMaxTTL,
      accessTokenNumUses: this.accessTokenNumUses,
      accessTokenNumUsesLimit: this.accessTokenNumUsesLimit,
      accessTokenPeriod: this.accessTokenPeriod,
      accessTokenLastUsedAt: this.accessTokenLastUsedAt,
      accessTokenLastRenewedAt: this.accessTokenLastRenewedAt,
      isAccessTokenRevoked: this.revoked,
      identityUAClientSecretId: this.identityUAClientSecretId,
      createdAt: this.createdAt,
      updatedAt: this.lastUpdatedAt
    };
  }
}
