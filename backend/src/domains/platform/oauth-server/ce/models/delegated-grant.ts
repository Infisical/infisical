import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import type { TSessionService, TVerifiedRefreshToken } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthDelegationMode, OauthProductResource } from "@app/lib/auth/oauth";

import { AuthorizationCode } from "./authorization-code";

type TDelegatedTokenClaims = Parameters<TSessionService["issueDelegatedTokens"]>[0]["claims"];

type TRefreshTokenPayload = TVerifiedRefreshToken["decodedToken"];

// What a token an OAuth application holds grants, and on whose behalf, whichever grant issued it. Either the scopes the
// user consented to or full delegation, never both, so the signed token carries exactly one delegation marker.
export class DelegatedGrant {
  private constructor(
    readonly userId: string,
    readonly orgId: string,
    private readonly authMethod: AuthMethod,
    private readonly issuingRootOrgId: string | undefined,
    private readonly isMfaVerified: boolean | undefined,
    private readonly mfaMethod: MfaMethod | undefined,
    private readonly grantedScopes: string[] | undefined,
    private readonly delegation: OauthDelegationMode.Full | undefined,
    readonly resource: string | undefined,
    // Set when `resource` is one a product serves, never for Infisical's own MCP server.
    readonly resourceKind: OauthProductResource | undefined
  ) {}

  // The caller has already checked the code was redeemable.
  static fromAuthorizationCode(code: AuthorizationCode): DelegatedGrant {
    return new DelegatedGrant(
      code.userId,
      code.orgId,
      code.authMethod,
      code.issuingRootOrgId,
      code.isMfaVerified,
      code.mfaMethod,
      code.scopes,
      undefined,
      code.resource,
      code.resourceKind
    );
  }

  // Carries the originally granted scopes forward, since a refresh must never broaden delegation. The resource binding is
  // signed as `aud`, which a first-party refresh token never carries. The kind of a product's resource is never taken
  // from the token (see `forProductResource`).
  static fromRefreshToken(decodedToken: TRefreshTokenPayload, clientId: string): DelegatedGrant {
    if (decodedToken.oauthClientId !== clientId) {
      throw new AuthenticationRefusedError({ message: "Refresh token was not issued to this client" });
    }

    const { organizationId } = decodedToken;
    if (!organizationId) throw new AuthenticationRefusedError({ message: "Invalid refresh token" });

    return new DelegatedGrant(
      decodedToken.userId,
      organizationId,
      decodedToken.authMethod,
      decodedToken.issuingRootOrgId,
      decodedToken.isMfaVerified,
      decodedToken.mfaMethod,
      decodedToken.scopes ?? [],
      undefined,
      "aud" in decodedToken && typeof decodedToken.aud === "string" ? decodedToken.aud : undefined,
      undefined
    );
  }

  // RFC 8693: the user's own permissions in the client's org, vouched for by its OIDC identity provider.
  static fromTokenExchange({
    userId,
    orgId,
    idpSatisfiesMfa
  }: {
    userId: string;
    orgId: string;
    idpSatisfiesMfa: boolean;
  }): DelegatedGrant {
    return new DelegatedGrant(
      userId,
      orgId,
      AuthMethod.OIDC,
      orgId,
      idpSatisfiesMfa || undefined,
      undefined,
      undefined,
      OauthDelegationMode.Full,
      undefined,
      undefined
    );
  }

  // Whether a refresh token says it was issued for a product's resource. The session's recorded grant decides; this
  // only tells the caller the grant is worth reading.
  static claimsProductResource(decodedToken: TRefreshTokenPayload): boolean {
    return "oauthResourceKind" in decodedToken && Boolean(decodedToken.oauthResourceKind);
  }

  // The same grant, for the product resource its session was recorded with. The kind comes from that record and not
  // from the refreshed token: one re-signed by a pod from before the claim existed has lost it.
  forProductResource(resourceKind: OauthProductResource): DelegatedGrant {
    return new DelegatedGrant(
      this.userId,
      this.orgId,
      this.authMethod,
      this.issuingRootOrgId,
      this.isMfaVerified,
      this.mfaMethod,
      this.grantedScopes,
      this.delegation,
      this.resource,
      resourceKind
    );
  }

  get scopes(): string[] {
    return this.grantedScopes ?? [];
  }

  // The `scope` of a token response (RFC 6749 section 5.1).
  get scope(): string {
    return this.scopes.join(" ");
  }

  claimsFor({ clientId, sessionId }: { clientId: string; sessionId: string }): TDelegatedTokenClaims {
    const claims = {
      oauthClientId: clientId,
      authMethod: this.authMethod,
      userId: this.userId,
      tokenVersionId: sessionId,
      organizationId: this.orgId,
      issuingRootOrgId: this.issuingRootOrgId,
      isMfaVerified: this.isMfaVerified,
      mfaMethod: this.mfaMethod,
      resource: this.resource,
      resourceKind: this.resourceKind
    };
    return this.delegation ? { ...claims, delegation: this.delegation } : { ...claims, scopes: this.scopes };
  }
}
