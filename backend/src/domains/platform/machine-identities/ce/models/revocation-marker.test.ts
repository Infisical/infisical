import { randomUUID } from "node:crypto";

import { IDENTITY_DISABLED_SCOPE, RevocationDenyReason, RevocationMarker } from "./revocation-marker";

const now = new Date("2026-01-01T00:00:00Z");
const before = now.getTime() - 1000;
const after = now.getTime() + 1000;

describe("RevocationMarker.denyReasonFor", () => {
  test("should refuse the exact token for a per-token marker whatever its issue time", () => {
    // Setup
    const identityId = randomUUID();
    const marker = RevocationMarker.forToken({ tokenId: "jti", identityId, expiresAt: new Date(after) }, now);

    // Action
    const reason = marker.denyReasonFor({ tokenId: "jti", identityId, issuedAtMs: after });

    // Assert
    expect(reason).toBe(RevocationDenyReason.Token);
  });

  test("should refuse tokens issued before an identity-wide revocation and let later ones through", () => {
    // Setup
    const identityId = randomUUID();
    const marker = RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: 60 }, now);

    // Action
    const reasons = [before, after].map((issuedAtMs) => marker.denyReasonFor({ tokenId: "t", identityId, issuedAtMs }));

    // Assert
    expect(reasons).toEqual([RevocationDenyReason.Identity, null]);
    expect(marker.id).toBe(identityId);
  });

  test("should name the matching scope for a scoped marker", () => {
    // Setup
    const identityId = randomUUID();
    const scoped = (scope: string) => RevocationMarker.forScope({ identityId, scope, maxTokenAgeSeconds: 60 }, now);
    const token = {
      tokenId: "t",
      identityId,
      issuedAtMs: before,
      clientSecretId: "cs",
      authMethod: "aws-auth",
      orgId: "o"
    };

    // Action
    const reasons = ["cs", "aws-auth", "o", "other"].map((scope) => scoped(scope).denyReasonFor(token));

    // Assert
    expect(reasons).toEqual([
      RevocationDenyReason.ClientSecret,
      RevocationDenyReason.AuthMethod,
      RevocationDenyReason.OrgMembership,
      null
    ]);
  });

  test("should refuse every token of a disabled identity, whenever it was issued", () => {
    // Setup
    const identityId = randomUUID();
    const marker = RevocationMarker.forDisabledIdentity({ identityId, maxTokenAgeSeconds: 60 }, now);

    // Action
    const reasons = [before, after].map((issuedAtMs) => marker.denyReasonFor({ tokenId: "t", identityId, issuedAtMs }));

    // Assert
    expect(reasons).toEqual([RevocationDenyReason.IdentityDisabled, RevocationDenyReason.IdentityDisabled]);
    expect(marker.scope).toBe(IDENTITY_DISABLED_SCOPE);
  });
});

describe("RevocationMarker.firstDenyReason", () => {
  test("should return the first reason in marker order", () => {
    // Setup
    const identityId = randomUUID();
    const markers = [
      RevocationMarker.forScope({ identityId, scope: "o", maxTokenAgeSeconds: 60 }, now),
      RevocationMarker.forToken({ tokenId: "t", identityId, expiresAt: new Date(after) }, now)
    ];

    // Action
    const reason = RevocationMarker.firstDenyReason(markers, {
      tokenId: "t",
      identityId,
      issuedAtMs: before,
      orgId: "o"
    });

    // Assert
    expect(reason).toBe(RevocationDenyReason.OrgMembership);
  });
});

describe("RevocationMarker.isMembershipReason", () => {
  test("should mark only the membership reasons as reversible", () => {
    // Setup
    const reasons = Object.values(RevocationDenyReason);

    // Action
    const reversible = reasons.filter((reason) => RevocationMarker.isMembershipReason(reason));

    // Assert
    expect(reversible).toEqual([RevocationDenyReason.OrgMembership, RevocationDenyReason.OrgMembershipInactive]);
  });
});

describe("RevocationMarker.isReversibleReason", () => {
  test("should mark the membership reasons and a disabled identity as reversible", () => {
    // Setup
    const reasons = Object.values(RevocationDenyReason);

    // Action
    const reversible = reasons.filter((reason) => RevocationMarker.isReversibleReason(reason));

    // Assert
    expect(reversible).toEqual([
      RevocationDenyReason.OrgMembership,
      RevocationDenyReason.OrgMembershipInactive,
      RevocationDenyReason.IdentityDisabled
    ]);
  });
});

describe("RevocationMarker.denyMessage", () => {
  test("should keep the legacy messages", () => {
    // Setup
    const reasons = Object.values(RevocationDenyReason);

    // Action
    const messages = reasons.map((reason) => RevocationMarker.denyMessage(reason, "Cannot renew"));

    // Assert
    expect(reasons).toEqual([
      "token",
      "identity",
      "client-secret",
      "auth-method",
      "org-membership",
      "org-membership-inactive",
      "identity-disabled"
    ]);
    expect(messages).toEqual([
      "Cannot renew: token has been revoked",
      "Cannot renew: identity tokens have been revoked",
      "Cannot renew: client secret has been revoked",
      "Cannot renew: auth method has been revoked",
      "Cannot renew: Identity is not a member of the organization",
      "Cannot renew: Identity organization membership is inactive",
      "Cannot renew: this machine identity is disabled. Ask an admin to enable it."
    ]);
  });
});
