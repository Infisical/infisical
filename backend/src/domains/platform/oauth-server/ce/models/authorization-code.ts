import { createHash } from "node:crypto";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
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
  // Granted, validated delegation scopes (recognized OauthScope values only). Resolved at consent time so the token
  // exchange does not have to re-parse the original space-delimited request.
  scopes?: string[];
  resource?: string;
};

export type TAuthorizationCodeIssue = Omit<TAuthorizationCodeRecord, "scopes"> & { scopes: string[] };

// RFC 7636 section 4.1: the code_verifier is 43-128 characters from the unreserved set [A-Z] / [a-z] / [0-9] / "-" /
// "." / "_" / "~". Enforcing this guarantees the verifier carries enough entropy that the challenge cannot be
// brute-forced against the token endpoint.
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

// What the user consented to, held until the client exchanges it for tokens: who, for which client, where the code was
// sent, and the PKCE challenge only that client can answer. A code is single use: the cache hands it out once.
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
    return Buffer.from(createHash("sha256").update(codeVerifier).digest()).toString("base64url");
  }

  // The value the client presents at the token endpoint, and the key the code is stored under.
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

  // Checks what the client presented at the token endpoint against what the consent recorded, in the order the grant
  // has always answered: whose code it is, where it was sent, then the PKCE proof. The redirect URI must match exactly,
  // unlike the registered-URI check at authorize, which lets a loopback URI vary its port.
  //
  // A client that registered without PKCE and sent no challenge needs no proof; one that requires it (`clientRequiresPkce`)
  // is refused a code that carries none.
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
