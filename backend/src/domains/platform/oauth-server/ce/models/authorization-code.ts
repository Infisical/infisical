import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { computePkceChallenge } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthGrantRefusalCode, OauthGrantRefusedError } from "./oauth-grant-refused-error";

// Stored in the key store as JSON, and read by pods of the previous release: the field names are frozen. The code
// itself is the key, so it is not a field.
export type TAuthorizationCodeRecord = {
  clientId: string;
  orgId: string;
  userId: string;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  tokenVersionId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: "S256";
  // Recognized OauthScope values only, resolved at consent so redemption doesn't re-parse the raw request.
  scopes?: string[];
  resource?: string;
};

export type TAuthorizationCodeIssue = Omit<TAuthorizationCodeRecord, "scopes"> & { scopes: string[] };

// RFC 7636 section 4.1: 43-128 unreserved characters, enough entropy that the challenge can't be brute-forced at the
// token endpoint.
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

// Held until the client exchanges it for tokens. Single use: the cache hands it out once.
export class AuthorizationCode {
  private constructor(
    private readonly secret: string,
    private readonly record: TAuthorizationCodeRecord
  ) {}

  static issue(grant: TAuthorizationCodeIssue): AuthorizationCode {
    return new AuthorizationCode(crypto.randomBytes(32).toString("hex"), { ...grant, scopes: [...grant.scopes] });
  }

  static restore(code: string, record: TAuthorizationCodeRecord): AuthorizationCode {
    return new AuthorizationCode(code, { ...record });
  }

  // The S256 challenge of a verifier (RFC 7636 section 4.2).
  static challengeFor(codeVerifier: string): string {
    return computePkceChallenge(codeVerifier);
  }

  // Also the key the code is stored under.
  get code(): string {
    return this.secret;
  }

  get clientId(): string {
    return this.record.clientId;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get userId(): string {
    return this.record.userId;
  }

  get authMethod(): AuthMethod {
    return this.record.authMethod;
  }

  get issuingRootOrgId(): string | undefined {
    return this.record.issuingRootOrgId;
  }

  get isMfaVerified(): boolean | undefined {
    return this.record.isMfaVerified;
  }

  get mfaMethod(): MfaMethod | undefined {
    return this.record.mfaMethod;
  }

  get tokenVersionId(): string {
    return this.record.tokenVersionId;
  }

  get scopes(): string[] {
    return [...(this.record.scopes ?? [])];
  }

  get resource(): string | undefined {
    return this.record.resource;
  }

  // Checks in the order the grant has always answered: client, redirect URI, then PKCE. The redirect URI must match
  // exactly, unlike at authorize, where a loopback URI may vary its port. A code without a challenge needs no proof
  // unless the client requires PKCE (`clientRequiresPkce`), in which case it's refused.
  assertRedeemableBy({
    clientId,
    redirectUri,
    codeVerifier,
    clientRequiresPkce
  }: {
    clientId: string;
    redirectUri?: string;
    codeVerifier?: string;
    clientRequiresPkce: boolean;
  }): void {
    if (this.record.clientId !== clientId) {
      // Legacy answers this one with a plain 401, not an RFC 6749 body; clients may match on it.
      throw new AuthenticationRefusedError({ message: "Authorization code was not issued to this client" });
    }

    if (!redirectUri || redirectUri !== this.record.redirectUri) {
      throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidGrant, "Redirect URI mismatch.");
    }

    if (this.record.codeChallenge) {
      if (!codeVerifier) throw new RuleViolationError({ message: "Missing PKCE code_verifier" });
      if (!CODE_VERIFIER_PATTERN.test(codeVerifier)) {
        throw new RuleViolationError({
          message: "Invalid PKCE code_verifier: must be 43-128 characters using only [A-Za-z0-9-._~]"
        });
      }
      if (AuthorizationCode.challengeFor(codeVerifier) !== this.record.codeChallenge) {
        throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidGrant, "PKCE challenge mismatch.");
      }
    } else if (clientRequiresPkce) {
      throw new RuleViolationError({ message: "This OAuth client requires PKCE" });
    }
  }

  toJSON(): TAuthorizationCodeRecord {
    return { ...this.record, scopes: this.record.scopes ? [...this.record.scopes] : undefined };
  }
}
