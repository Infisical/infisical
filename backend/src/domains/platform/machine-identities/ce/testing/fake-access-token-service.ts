import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { AccessToken } from "../models/access-token";
import { TIdentityAccessTokenJwtPayload } from "../models/access-token-claims";
import {
  TAccessTokenService,
  TAccessTokenTransaction,
  TIssueAccessTokenInput,
  TIssuedAccessToken,
  TValidatedAccessToken
} from "../services/dependencies";

const issueToken = (input: TIssueAccessTokenInput, name: string | null = null): TIssuedAccessToken => {
  const { requestedTTL, requestedMaxTTL } = input.policy.requestedTtls();
  const identityAccessToken = AccessToken.issue({
    identityId: input.identityId,
    authMethod: input.authMethod,
    subOrganizationId: input.subOrganizationId,
    accessTokenTTL: requestedTTL,
    accessTokenMaxTTL: requestedMaxTTL,
    accessTokenNumUsesLimit: input.policy.accessTokenNumUsesLimit,
    accessTokenPeriod: input.policy.accessTokenPeriod,
    name,
    clientSecretId: input.clientSecretId
  });
  return { accessToken: `fake-access-token.${identityAccessToken.id}`, identityAccessToken };
};

// State-based: it signs nothing. A token is `fake-access-token.<id>`, and renew, revoke and validate answer for tokens
// it issued or a test seeded. Every revocation is recorded for assertions.
export class FakeAccessTokenService implements TAccessTokenService {
  readonly issued: { input: TIssueAccessTokenInput; result: TIssuedAccessToken; persistedName?: string | null }[] = [];

  readonly revokedTokens: { tokenId: string; identityId: string; expiresAt: Date }[] = [];

  readonly revokedIdentities: string[] = [];

  readonly revokedClientSecrets: { identityId: string; clientSecretId: string }[] = [];

  readonly revokedAuthMethods: { identityId: string; authMethod: IdentityAuthMethod }[] = [];

  readonly disabledIdentityMarkers = new Set<string>();

  readonly pruneRuns: ("tokens" | "revocations")[] = [];

  readonly orgMembershipMarkers = new Set<string>();

  readonly bumpedVersions: string[] = [];

  readonly invalidatedTrustedIps: { identityId: string; authMethod: IdentityAuthMethod }[] = [];

  private readonly validations = new Map<string, TValidatedAccessToken>();

  // What validate answers for a token whose identityAccessTokenId (or jti) is tokenId.
  seedValidation(tokenId: string, result: TValidatedAccessToken): this {
    this.validations.set(tokenId, result);
    return this;
  }

  async issue(input: TIssueAccessTokenInput): Promise<TIssuedAccessToken> {
    const result = issueToken(input);
    this.issued.push({ input, result });
    return result;
  }

  async renew({
    accessToken
  }: {
    accessToken: string;
    clientCertificate?: string;
  }): Promise<{ accessToken: string; expiresIn: number; accessTokenMaxTTL: number }> {
    const found = this.findIssued(accessToken, "Cannot renew revoked or unknown access token");
    return {
      accessToken: found.result.accessToken,
      expiresIn: found.result.identityAccessToken.accessTokenTTL,
      accessTokenMaxTTL: found.result.identityAccessToken.accessTokenMaxTTL
    };
  }

  async revoke(
    accessToken: string
  ): Promise<{ revokedToken: { id: string; identityId: string; isAccessTokenRevoked: true } }> {
    const { identityAccessToken } = this.findIssued(accessToken, "Failed to authorize: token has been revoked").result;
    this.revokedTokens.push({
      tokenId: identityAccessToken.id,
      identityId: identityAccessToken.identityId,
      expiresAt: new Date()
    });
    return {
      revokedToken: {
        id: identityAccessToken.id,
        identityId: identityAccessToken.identityId,
        isAccessTokenRevoked: true
      }
    };
  }

  async validate({ token }: { token: TIdentityAccessTokenJwtPayload }): Promise<TValidatedAccessToken> {
    const tokenId = token.jti ?? token.identityAccessTokenId;
    const result = this.validations.get(tokenId);
    if (!result || this.revokedTokens.some((revoked) => revoked.tokenId === tokenId)) {
      throw new AuthenticationRefusedError({ message: "Failed to authorize: token has been revoked" });
    }
    return result;
  }

  async revokeToken(input: { tokenId: string; identityId: string; expiresAt: Date }): Promise<void> {
    this.revokedTokens.push(input);
  }

  async revokeAllForIdentity(identityId: string): Promise<void> {
    this.revokedIdentities.push(identityId);
  }

  async revokeAllForClientSecret(input: { identityId: string; clientSecretId: string }): Promise<void> {
    this.revokedClientSecrets.push(input);
  }

  async bumpRevocationVersion(identityId: string): Promise<void> {
    this.bumpedVersions.push(identityId);
  }

  async invalidateTrustedIps(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void> {
    this.invalidatedTrustedIps.push(input);
  }

  within(tx: TTransaction): TAccessTokenTransaction {
    void tx;
    return {
      issuePersisted: async ({ name, ...input }) => {
        const result = issueToken(input, name);
        this.issued.push({ input, result, persistedName: name });
        return result;
      },
      insertIdentityRevocation: async (identityId) => {
        this.revokedIdentities.push(identityId);
      },
      insertOrgMembershipRevocation: async ({ identityId, orgId }) => {
        this.orgMembershipMarkers.add(`${identityId}:${orgId}`);
      },
      removeOrgMembershipRevocations: async ({ identityId, orgId }) => {
        this.orgMembershipMarkers.delete(`${identityId}:${orgId}`);
      },
      insertAuthMethodRevocation: async (input) => {
        this.revokedAuthMethods.push(input);
      },
      insertIdentityDisabledRevocation: async (identityId) => {
        this.disabledIdentityMarkers.add(identityId);
      },
      removeIdentityDisabledRevocations: async (identityId) => {
        this.disabledIdentityMarkers.delete(identityId);
      }
    };
  }

  async pruneExpiredTokens(): Promise<number> {
    this.pruneRuns.push("tokens");
    return 0;
  }

  async pruneExpiredRevocations(): Promise<number> {
    this.pruneRuns.push("revocations");
    return 0;
  }

  private findIssued(accessToken: string, refusal: string) {
    const found = this.issued.find((entry) => entry.result.accessToken === accessToken);
    const isRevoked =
      found && this.revokedTokens.some((revoked) => revoked.tokenId === found.result.identityAccessToken.id);
    if (!found || isRevoked) throw new AuthenticationRefusedError({ message: refusal });
    return found;
  }
}
