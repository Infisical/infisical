import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { computePkceChallenge, OauthProductResource } from "@app/lib/auth/oauth";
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
  // Set only for a resource a product serves; absent means Infisical's own MCP server (or no resource). A pod of a
  // release before this field drops it, which is why a refresh takes the kind from the session's recorded grant.
  resourceKind?: OauthProductResource;
};

export type TAuthorizationCodeIssue = Omit<TAuthorizationCodeRecord, "scopes"> & { scopes: string[] };

// RFC 7636 section 4.1: 43-128 unreserved characters, enough entropy that the challenge can't be brute-forced at the
// token endpoint.
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

// Held until the client exchanges it for tokens. Single use: the cache hands it out once.
export class AuthorizationCode {
  private constructor(
    private readonly secret: string,
    private readonly issuedToClientId: string,
    readonly orgId: string,
    readonly userId: string,
    readonly authMethod: AuthMethod,
    readonly issuingRootOrgId: string | undefined,
    readonly isMfaVerified: boolean | undefined,
    readonly mfaMethod: MfaMethod | undefined,
    readonly tokenVersionId: string,
    private readonly redirectUri: string,
    private readonly codeChallenge: string | undefined,
    private readonly codeChallengeMethod: "S256" | undefined,
    private readonly grantedScopes: string[] | undefined,
    readonly resource: string | undefined,
    readonly resourceKind: OauthProductResource | undefined
  ) {}

  static issue(grant: TAuthorizationCodeIssue): AuthorizationCode {
    return AuthorizationCode.instantiate(crypto.randomBytes(32).toString("hex"), {
      ...grant,
      scopes: [...grant.scopes]
    });
  }

  static restore(code: string, record: TAuthorizationCodeRecord): AuthorizationCode {
    return AuthorizationCode.instantiate(code, { ...record, scopes: record.scopes ? [...record.scopes] : undefined });
  }

  // Also the key the code is stored under.
  get code(): string {
    return this.secret;
  }

  get clientId(): string {
    return this.issuedToClientId;
  }

  get scopes(): string[] {
    return [...(this.grantedScopes ?? [])];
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
    if (this.issuedToClientId !== clientId) {
      throw new AuthenticationRefusedError({ message: "Authorization code was not issued to this client" });
    }

    if (!redirectUri || redirectUri !== this.redirectUri) {
      throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidGrant, "Redirect URI mismatch.");
    }

    if (this.codeChallenge) {
      if (!codeVerifier) throw new RuleViolationError({ message: "Missing PKCE code_verifier" });
      if (!CODE_VERIFIER_PATTERN.test(codeVerifier)) {
        throw new RuleViolationError({
          message: "Invalid PKCE code_verifier: must be 43-128 characters using only [A-Za-z0-9-._~]"
        });
      }
      if (computePkceChallenge(codeVerifier) !== this.codeChallenge) {
        throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidGrant, "PKCE challenge mismatch.");
      }
    } else if (clientRequiresPkce) {
      throw new RuleViolationError({ message: "This OAuth client requires PKCE" });
    }
  }

  toJSON(): TAuthorizationCodeRecord {
    return {
      clientId: this.issuedToClientId,
      orgId: this.orgId,
      userId: this.userId,
      authMethod: this.authMethod,
      issuingRootOrgId: this.issuingRootOrgId,
      isMfaVerified: this.isMfaVerified,
      mfaMethod: this.mfaMethod,
      tokenVersionId: this.tokenVersionId,
      redirectUri: this.redirectUri,
      codeChallenge: this.codeChallenge,
      codeChallengeMethod: this.codeChallengeMethod,
      scopes: this.grantedScopes ? [...this.grantedScopes] : undefined,
      resource: this.resource,
      resourceKind: this.resourceKind
    };
  }

  private static instantiate(code: string, record: TAuthorizationCodeRecord): AuthorizationCode {
    return new AuthorizationCode(
      code,
      record.clientId,
      record.orgId,
      record.userId,
      record.authMethod,
      record.issuingRootOrgId,
      record.isMfaVerified,
      record.mfaMethod,
      record.tokenVersionId,
      record.redirectUri,
      record.codeChallenge,
      record.codeChallengeMethod,
      record.scopes,
      record.resource,
      record.resourceKind
    );
  }
}
