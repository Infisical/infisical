import { randomUUID } from "node:crypto";

import { IDENTITY_DISABLED_MESSAGE } from "./identity";

export type TRevocationMarkerRecord = {
  // The JWT jti for a per-token marker, the identity id for an identity-wide one, a random id for a scoped one.
  id: string;
  identityId: string;
  expiresAt: Date;
  // Set on every marker but a per-token one: tokens issued before it are refused.
  revokedAt: Date | null;
  // Null for per-token and identity-wide markers. Otherwise a client secret id, an auth method or an org id.
  scope: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// Why a token is refused. Frozen strings: the revocation verdict cache stores them and pods of the previous release
// read them.
export enum RevocationDenyReason {
  Token = "token",
  Identity = "identity",
  ClientSecret = "client-secret",
  AuthMethod = "auth-method",
  OrgMembership = "org-membership",
  OrgMembershipInactive = "org-membership-inactive",
  IdentityDisabled = "identity-disabled"
}

// The scope of the marker a disabled identity holds. Never an auth method name, a client secret id or an org id.
export const IDENTITY_DISABLED_SCOPE = "identity-disabled";

export type TRevocationDenyMessagePrefix = "Failed to authorize" | "Cannot renew";

export type TRevocationCheckedToken = {
  tokenId: string;
  identityId: string;
  issuedAtMs: number;
  clientSecretId?: string;
  authMethod?: string;
  orgId?: string;
};

const DENY_MESSAGE_SUFFIX: Record<RevocationDenyReason, string> = {
  [RevocationDenyReason.Token]: "token has been revoked",
  [RevocationDenyReason.Identity]: "identity tokens have been revoked",
  [RevocationDenyReason.ClientSecret]: "client secret has been revoked",
  [RevocationDenyReason.AuthMethod]: "auth method has been revoked",
  [RevocationDenyReason.OrgMembership]: "Identity is not a member of the organization",
  [RevocationDenyReason.OrgMembershipInactive]: "Identity organization membership is inactive",
  [RevocationDenyReason.IdentityDisabled]: IDENTITY_DISABLED_MESSAGE
};

// A row that refuses identity access tokens until it expires. Every marker outlives the tokens it can block, so a
// marker that expired can be pruned.
export class RevocationMarker {
  private constructor(
    private readonly markerId: string,
    private readonly markerIdentityId: string,
    private readonly markerExpiresAt: Date,
    private readonly markerRevokedAt: Date | null,
    private readonly markerScope: string | null,
    private readonly markerCreatedAt: Date,
    private readonly markerUpdatedAt: Date
  ) {}

  // Refuses one token by id. The caller computes the latest expiry of any JWT it must block.
  static forToken(
    { tokenId, identityId, expiresAt }: { tokenId: string; identityId: string; expiresAt: Date },
    now = new Date()
  ) {
    return new RevocationMarker(tokenId, identityId, expiresAt, null, null, now, now);
  }

  // Refuses every token of the identity issued before now. One per identity: its id is the identity id.
  static forIdentity(
    { identityId, maxTokenAgeSeconds }: { identityId: string; maxTokenAgeSeconds: number },
    now = new Date()
  ) {
    return new RevocationMarker(
      identityId,
      identityId,
      new Date(now.getTime() + maxTokenAgeSeconds * 1000),
      now,
      null,
      now,
      now
    );
  }

  // Refuses the identity's tokens issued before now whose client secret, auth method or org matches the scope.
  static forScope(
    { identityId, scope, maxTokenAgeSeconds }: { identityId: string; scope: string; maxTokenAgeSeconds: number },
    now = new Date()
  ) {
    return new RevocationMarker(
      randomUUID(),
      identityId,
      new Date(now.getTime() + maxTokenAgeSeconds * 1000),
      now,
      scope,
      now,
      now
    );
  }

  // Refuses every token of the identity, whenever it was issued, until enabling the identity removes the marker. A
  // disabled identity is issued no tokens, so the usual expiry still outlives every token the marker has to block.
  static forDisabledIdentity(
    { identityId, maxTokenAgeSeconds }: { identityId: string; maxTokenAgeSeconds: number },
    now = new Date()
  ) {
    return RevocationMarker.forScope({ identityId, scope: IDENTITY_DISABLED_SCOPE, maxTokenAgeSeconds }, now);
  }

  static restore(record: TRevocationMarkerRecord): RevocationMarker {
    return new RevocationMarker(
      record.id,
      record.identityId,
      record.expiresAt,
      record.revokedAt ?? null,
      record.scope ?? null,
      record.createdAt,
      record.updatedAt
    );
  }

  // The first reason across the markers, in their order, like the legacy evaluation.
  static firstDenyReason(markers: RevocationMarker[], token: TRevocationCheckedToken): RevocationDenyReason | null {
    for (const marker of markers) {
      const reason = marker.denyReasonFor(token);
      if (reason) return reason;
    }
    return null;
  }

  // Membership denies can be undone (re-added, reactivated, access through a group), so their cached verdicts are
  // trusted only while the identity's revocation version holds.
  static isMembershipReason(reason: RevocationDenyReason): boolean {
    return reason === RevocationDenyReason.OrgMembership || reason === RevocationDenyReason.OrgMembershipInactive;
  }

  // Denies that end without a new token being issued: restoring the membership or enabling the identity lets the same
  // token work again, so their cached verdicts are trusted only while the identity's revocation version holds.
  static isReversibleReason(reason: RevocationDenyReason): boolean {
    return RevocationMarker.isMembershipReason(reason) || reason === RevocationDenyReason.IdentityDisabled;
  }

  static denyMessage(reason: RevocationDenyReason, prefix: TRevocationDenyMessagePrefix): string {
    return `${prefix}: ${DENY_MESSAGE_SUFFIX[reason]}`;
  }

  get id(): string {
    return this.markerId;
  }

  get identityId(): string {
    return this.markerIdentityId;
  }

  get expiresAt(): Date {
    return this.markerExpiresAt;
  }

  get revokedAt(): Date | null {
    return this.markerRevokedAt;
  }

  get scope(): string | null {
    return this.markerScope;
  }

  isExpired(now: Date = new Date()): boolean {
    return this.markerExpiresAt.getTime() <= now.getTime();
  }

  denyReasonFor({ tokenId, identityId, issuedAtMs, clientSecretId, authMethod, orgId }: TRevocationCheckedToken) {
    const issuedBeforeRevocation = issuedAtMs < (this.markerRevokedAt ?? this.markerCreatedAt).getTime();
    if (this.markerScope === null) {
      if (this.markerId === tokenId) return RevocationDenyReason.Token;
      if (this.markerId === identityId && issuedBeforeRevocation) return RevocationDenyReason.Identity;
      return null;
    }
    // Not compared with the issue time: a login racing the disable can sign its token just after the marker.
    if (this.markerScope === IDENTITY_DISABLED_SCOPE) return RevocationDenyReason.IdentityDisabled;
    if (!issuedBeforeRevocation) return null;
    if (clientSecretId && this.markerScope === clientSecretId) return RevocationDenyReason.ClientSecret;
    if (authMethod && this.markerScope === authMethod) return RevocationDenyReason.AuthMethod;
    if (orgId && this.markerScope === orgId) return RevocationDenyReason.OrgMembership;
    return null;
  }

  toJSON(): TRevocationMarkerRecord {
    return {
      id: this.markerId,
      identityId: this.markerIdentityId,
      expiresAt: this.markerExpiresAt,
      revokedAt: this.markerRevokedAt,
      scope: this.markerScope,
      createdAt: this.markerCreatedAt,
      updatedAt: this.markerUpdatedAt
    };
  }
}
