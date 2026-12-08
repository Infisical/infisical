import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";

export type TAccessTokenRecord = {
  id: string;
  identityId: string;
  authMethod: IdentityAuthMethod;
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

// Ten years: the longest TTL a token can be configured with.
export const MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS = 315_360_000;

// Kept past a marker's computed expiry so clock drift between servers and a lagging replica cannot drop a marker
// before the last token it blocks has expired.
const REVOCATION_MARKER_SKEW_SECONDS = 300;

type TAccessTokenEditableField = "name" | "isAccessTokenRevoked";

// One identity access token. Only Token Auth stores a row when it issues one (admins list and name them); every other
// method issues a JWT with an id and no row. Rows of tokens issued before JWTs carried their own claims are still read
// to renew and validate them.
export class AccessToken {
  private constructor(
    private readonly tokenId: string,
    private readonly tokenIdentityId: string,
    private readonly tokenAuthMethod: IdentityAuthMethod,
    private readonly tokenSubOrganizationId: string | null,
    private currentName: string | null,
    private readonly ttl: number,
    private readonly maxTtl: number,
    private readonly numUses: number,
    private readonly numUsesLimit: number,
    private readonly period: number,
    private readonly lastUsedAt: Date | null,
    private readonly lastRenewedAt: Date | null,
    private revoked: boolean,
    private readonly clientSecretId: string | null,
    private readonly tokenCreatedAt: Date,
    private lastUpdatedAt: Date
  ) {}

  private readonly setFields = new Set<TAccessTokenEditableField>();

  // `accessTokenTTL` is the TTL the token was issued with (already capped), not the configured one.
  static issue(
    input: {
      identityId: string;
      authMethod: IdentityAuthMethod;
      subOrganizationId: string | null;
      accessTokenTTL: number;
      accessTokenMaxTTL: number;
      accessTokenNumUsesLimit: number;
      accessTokenPeriod: number;
      name?: string | null;
      // Universal Auth only: the client secret the identity logged in with.
      clientSecretId?: string | null;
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
      input.clientSecretId ?? null,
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

  // The longest one JWT of this token can be handed out for: its period or TTL, never above the ceiling.
  static singleIssuanceTtlCap({
    requestedTTL,
    accessTokenPeriod,
    ceilingSeconds
  }: {
    requestedTTL: number;
    accessTokenPeriod: number;
    ceilingSeconds: number;
  }): number {
    const effectiveRequested = accessTokenPeriod > 0 ? accessTokenPeriod : requestedTTL;
    return effectiveRequested > 0 ? Math.min(effectiveRequested, ceilingSeconds) : ceilingSeconds;
  }

  // A per-token revocation marker's expiry for a token that can be presented until deadlineSeconds.
  static revocationMarkerExpiryAt(deadlineSeconds: number): Date {
    return new Date((deadlineSeconds + REVOCATION_MARKER_SKEW_SECONDS) * 1000);
  }

  get id(): string {
    return this.tokenId;
  }

  get identityId(): string {
    return this.tokenIdentityId;
  }

  get authMethod(): IdentityAuthMethod {
    return this.tokenAuthMethod;
  }

  get subOrganizationId(): string | null {
    return this.tokenSubOrganizationId;
  }

  get name(): string | null {
    return this.currentName;
  }

  get accessTokenTTL(): number {
    return this.ttl;
  }

  get accessTokenMaxTTL(): number {
    return this.maxTtl;
  }

  get accessTokenNumUsesLimit(): number {
    return this.numUsesLimit;
  }

  get accessTokenPeriod(): number {
    return this.period;
  }

  get identityUAClientSecretId(): string | null {
    return this.clientSecretId;
  }

  get createdAt(): Date {
    return this.tokenCreatedAt;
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

  // How long a per-token marker must refuse this token when an admin revokes it by id, with no JWT in hand: one full
  // issuance from now, capped at its max TTL from creation. The row's TTLs never change, so it covers any renewal.
  revocationMarkerExpiry({ ceilingSeconds, now = new Date() }: { ceilingSeconds: number; now?: Date }): Date {
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const createdAtSeconds = Math.floor(this.tokenCreatedAt.getTime() / 1000);
    const nowPlusCap =
      nowSeconds +
      AccessToken.singleIssuanceTtlCap({
        requestedTTL: this.ttl,
        accessTokenPeriod: this.period,
        ceilingSeconds
      });
    const tightenedSeconds = this.maxTtl > 0 ? Math.min(createdAtSeconds + this.maxTtl, nowPlusCap) : nowPlusCap;
    return AccessToken.revocationMarkerExpiryAt(tightenedSeconds);
  }

  rename(name: string | null, now: Date = new Date()): void {
    this.currentName = name;
    this.lastUpdatedAt = now;
    this.setFields.add("name");
  }

  revoke(now: Date = new Date()): void {
    this.revoked = true;
    this.lastUpdatedAt = now;
    this.setFields.add("isAccessTokenRevoked");
  }

  // The columns set since the row was read: all an update writes, so a rename cannot undo a revoke or the other way round.
  changes(): Partial<Pick<TAccessTokenRecord, TAccessTokenEditableField>> {
    const record = this.toJSON();
    return Object.fromEntries([...this.setFields].map((field) => [field, record[field]]));
  }

  toJSON(): TAccessTokenRecord {
    return {
      id: this.tokenId,
      identityId: this.tokenIdentityId,
      authMethod: this.tokenAuthMethod,
      subOrganizationId: this.tokenSubOrganizationId,
      name: this.currentName,
      accessTokenTTL: this.ttl,
      accessTokenMaxTTL: this.maxTtl,
      accessTokenNumUses: this.numUses,
      accessTokenNumUsesLimit: this.numUsesLimit,
      accessTokenPeriod: this.period,
      accessTokenLastUsedAt: this.lastUsedAt,
      accessTokenLastRenewedAt: this.lastRenewedAt,
      isAccessTokenRevoked: this.revoked,
      identityUAClientSecretId: this.clientSecretId,
      createdAt: this.tokenCreatedAt,
      updatedAt: this.lastUpdatedAt
    };
  }
}
