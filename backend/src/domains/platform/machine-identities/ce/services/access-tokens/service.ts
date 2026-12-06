import { IdentityAuthMethod } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { delay } from "@app/lib/delay";
import { logger } from "@app/lib/logger";
import { recordTokenRenewalMetric } from "@app/lib/telemetry/metrics";
import {
  TCoreTokenClaims,
  TIdentityAccessTokenJwtPayload
} from "@app/services/identity-access-token/identity-access-token-types";

import { AccessTokenClaims } from "../../models/access-token-claims";
import { AccessTokenPolicy } from "../../models/access-token-policy";
import {
  RevocationDenyReason,
  RevocationMarker,
  TRevocationCheckedToken,
  TRevocationDenyMessagePrefix
} from "../../models/revocation-marker";
import {
  TAccessTokenService,
  TAccessTokenSigner,
  TAccessTokenStore,
  TAccessTokenTransaction,
  TIdentityStore,
  TIssueAccessTokenInput,
  TIssuedAccessToken,
  TMachineIdentitiesStores,
  TRevocationCache,
  TRevocationStore,
  TTokenUsesCache,
  TTrustedIpCache,
  TValidatedAccessToken
} from "../dependencies";
import { AccessTokenTransaction } from "./access-token-transaction";
import { planAccessTokenIssuance } from "./issuance";

export type TAccessTokenServiceConfig = {
  // MAX_MACHINE_IDENTITY_TOKEN_AGE: the most one JWT can live, and how long a revocation marker outlives the tokens it
  // can block.
  maxMachineIdentityTokenAgeSeconds: number;
  legacyAccessTokenExpirationEnforcedAt: Date;
};

const TOKEN_PRUNE_BATCH_SIZE = 5000;
const TOKEN_PRUNE_PAUSE_MS = 500;
const REVOCATION_PRUNE_BATCH_SIZE = 10000;
const REVOCATION_PRUNE_PAUSE_MS = 10;
const PRUNE_MAX_CONSECUTIVE_FAILURES = 3;

const UNKNOWN_TOKEN_MESSAGE = "Cannot renew revoked or unknown access token";
const USAGE_LIMIT_MESSAGE = "Failed to authorize: token usage limit reached";

const pruneInBatches = async ({
  deleteBatch,
  pauseMs,
  failureMessage
}: {
  deleteBatch: () => Promise<number>;
  pauseMs: number;
  failureMessage: string;
}): Promise<{ deleted: number; gaveUp: boolean }> => {
  let deleted = 0;
  let consecutiveFailures = 0;
  let lastBatch = 0;
  do {
    try {
      // eslint-disable-next-line no-await-in-loop
      lastBatch = await deleteBatch();
      consecutiveFailures = 0;
      deleted += lastBatch;
    } catch (error) {
      consecutiveFailures += 1;
      lastBatch = 0;
      logger.error(error, failureMessage);
    }
    // A pause between batches gives the database room to breathe.
    // eslint-disable-next-line no-await-in-loop
    await delay(pauseMs);
  } while (lastBatch > 0 || (consecutiveFailures > 0 && consecutiveFailures < PRUNE_MAX_CONSECUTIVE_FAILURES));

  return { deleted, gaveUp: consecutiveFailures >= PRUNE_MAX_CONSECUTIVE_FAILURES };
};

export class AccessTokenService implements TAccessTokenService {
  constructor(
    private readonly accessTokenStore: TAccessTokenStore,
    private readonly revocationStore: TRevocationStore,
    private readonly identityStore: Pick<TIdentityStore, "findTrustedIpsByAuthMethod">,
    private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesStores>,
    private readonly revocationCache: TRevocationCache,
    private readonly tokenUsesCache: TTokenUsesCache,
    private readonly trustedIpCache: TTrustedIpCache,
    private readonly signer: TAccessTokenSigner,
    private readonly membershipService: Pick<TMembershipService, "findEffectiveOrgMembership">,
    private readonly actorContextService: Pick<TActorContextService, "findActorOrg">,
    private readonly config: TAccessTokenServiceConfig
  ) {}

  async issue(input: TIssueAccessTokenInput): Promise<TIssuedAccessToken> {
    const { token, claims, ttl } = planAccessTokenIssuance(input, {
      name: null,
      ceilingSeconds: this.config.maxMachineIdentityTokenAgeSeconds
    });
    const accessToken = this.signer.sign(claims, ttl);
    if (token.accessTokenNumUsesLimit > 0) {
      await this.tokenUsesCache.setRemaining({
        identityId: token.identityId,
        tokenId: token.id,
        usesRemaining: token.accessTokenNumUsesLimit,
        ttlSeconds: AccessTokenClaims.usesCounterTtl(ttl)
      });
    }
    return { accessToken, identityAccessToken: token };
  }

  async renew(input: {
    accessToken: string;
    clientCertificate?: string;
  }): Promise<{ accessToken: string; expiresIn: number; accessTokenMaxTTL: number }> {
    try {
      const result = await this.$renew(input);
      recordTokenRenewalMetric({ outcome: "success" });
      return result;
    } catch (error) {
      recordTokenRenewalMetric({ outcome: "failure", error });
      throw error;
    }
  }

  async revoke(
    accessToken: string
  ): Promise<{ revokedToken: { id: string; identityId: string; isAccessTokenRevoked: true } }> {
    const token = AccessTokenClaims.assertCoreClaims(this.$verify(accessToken));
    const claims = await this.$resolveClaims(token);

    await this.revocationStore.insert(
      RevocationMarker.forToken({
        tokenId: claims.tokenId,
        identityId: token.identityId,
        expiresAt: claims.revocationMarkerExpiry({ ceilingSeconds: this.config.maxMachineIdentityTokenAgeSeconds })
      })
    );
    await this.bumpRevocationVersion(token.identityId);

    return {
      revokedToken: { id: token.identityAccessTokenId, identityId: token.identityId, isAccessTokenRevoked: true }
    };
  }

  async validate({
    token: rawToken,
    ipAddress,
    clientCertificate
  }: {
    token: TIdentityAccessTokenJwtPayload;
    ipAddress?: string;
    clientCertificate?: string;
  }): Promise<TValidatedAccessToken> {
    const token = AccessTokenClaims.assertCoreClaims(rawToken);
    AccessTokenClaims.assertCertificateBinding({
      cnf: token.cnf,
      clientCertificate,
      messagePrefix: "Failed to authorize"
    });
    const claims = await this.$resolveClaims(token);
    this.$assertWithinLegacyMaxAge(token);

    const usesSelector = { identityId: claims.identityId, tokenId: claims.tokenId };
    const [, remaining] = await Promise.all([
      this.$assertNotRevoked(claims.revocationCheck(), "Failed to authorize"),
      this.tokenUsesCache.findRemaining(usesSelector)
    ]);

    // Null is unlimited, or a counter Redis lost.
    if (remaining !== null && remaining <= 0) {
      throw new AuthenticationRefusedError({ message: USAGE_LIMIT_MESSAGE });
    }

    if (claims.hasUsesLimit()) {
      if (remaining === null) {
        // The JWT was verified before the counter was read; one that expired in between gets no fresh budget.
        claims.assertNotExpired();
        await this.tokenUsesCache.seedRemainingIfMissing({
          ...usesSelector,
          usesRemaining: claims.numUsesLimit,
          ttlSeconds: claims.reseededUsesCounterTtl({
            legacyEnforcedAt: this.config.legacyAccessTokenExpirationEnforcedAt,
            ceilingSeconds: this.config.maxMachineIdentityTokenAgeSeconds
          })
        });
      }
      const left = await this.tokenUsesCache.decrement(usesSelector);
      if (left === null) {
        throw new AuthenticationRefusedError({
          message: "Failed to authorize: token usage could not be recorded, please retry the request"
        });
      }
      if (left < 0) throw new AuthenticationRefusedError({ message: USAGE_LIMIT_MESSAGE });
    }

    if (ipAddress) {
      const trustedIps = await this.trustedIpCache.getOrLoad(
        { identityId: claims.identityId, authMethod: claims.authMethod },
        () => this.identityStore.findTrustedIpsByAuthMethod(claims.identityId, claims.authMethod)
      );
      if (trustedIps && AccessTokenPolicy.restrictsIps(trustedIps)) {
        AccessTokenPolicy.assertIpTrusted(ipAddress, trustedIps);
      }
    }

    return {
      identityId: claims.identityId,
      identityName: claims.identityName,
      name: claims.identityName,
      orgId: claims.orgId,
      rootOrgId: claims.rootOrgId,
      parentOrgId: claims.parentOrgId,
      orgName: undefined,
      authMethod: claims.authMethod
    };
  }

  async revokeToken({
    tokenId,
    identityId,
    expiresAt
  }: {
    tokenId: string;
    identityId: string;
    expiresAt: Date;
  }): Promise<void> {
    // A marker that has already expired could block nothing.
    if (expiresAt.getTime() <= Date.now()) return;
    await this.revocationStore.insert(RevocationMarker.forToken({ tokenId, identityId, expiresAt }));
    await this.bumpRevocationVersion(identityId);
  }

  async revokeAllForIdentity(identityId: string): Promise<void> {
    await this.revocationStore.insert(
      RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: this.config.maxMachineIdentityTokenAgeSeconds })
    );
    await this.bumpRevocationVersion(identityId);
  }

  async revokeAllForClientSecret({
    identityId,
    clientSecretId
  }: {
    identityId: string;
    clientSecretId: string;
  }): Promise<void> {
    await this.revocationStore.insert(this.$scopedMarker(identityId, clientSecretId));
    await this.bumpRevocationVersion(identityId);
  }

  async revokeAllForAuthMethod({
    identityId,
    authMethod
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
  }): Promise<void> {
    await this.revocationStore.insert(this.$scopedMarker(identityId, authMethod));
    await this.bumpRevocationVersion(identityId);
  }

  // Run after the marker is saved and outside any transaction, so a request reading in parallel cannot cache an allow
  // under the old version.
  async bumpRevocationVersion(identityId: string): Promise<void> {
    try {
      await this.revocationCache.bumpVersion(identityId);
    } catch (error) {
      logger.warn(error, `identity-revocation: failed to bump version [identityId=${identityId}]`);
    }
  }

  async invalidateTrustedIps({
    identityId,
    authMethod
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
  }): Promise<void> {
    await this.trustedIpCache.invalidate({ identityId, authMethod });
  }

  within(tx: TTransaction): TAccessTokenTransaction {
    return new AccessTokenTransaction(
      this.transactionRunner.within(tx),
      this.signer,
      this.config.maxMachineIdentityTokenAgeSeconds
    );
  }

  async pruneExpiredTokens(): Promise<number> {
    logger.info(`frequent-resource-cleanup: remove expired access token started`);
    // One "now" for the whole run, or tokens expiring while it runs keep it looping.
    const now = new Date();
    const { deleted, gaveUp } = await pruneInBatches({
      deleteBatch: () =>
        this.transactionRunner.run(({ stores }) =>
          stores.accessTokenStore.deleteExpiredBatch({ now, limit: TOKEN_PRUNE_BATCH_SIZE })
        ),
      pauseMs: TOKEN_PRUNE_PAUSE_MS,
      failureMessage: "Failed to delete a batch of expired identity access tokens on pruning"
    });
    if (gaveUp) {
      logger.error(
        `IdentityAccessTokenPrune: Pruning failed and stopped after ${PRUNE_MAX_CONSECUTIVE_FAILURES} consecutive retries.`
      );
    }
    logger.info(`frequent-resource-cleanup: remove expired access token completed. Deleted ${deleted} tokens.`);
    return deleted;
  }

  async pruneExpiredRevocations(): Promise<number> {
    logger.info(`resource-cleanup: remove expired identity access token revocations started`);
    const { deleted, gaveUp } = await pruneInBatches({
      deleteBatch: () =>
        this.transactionRunner.run(({ stores }) =>
          stores.revocationStore.deleteExpiredBatch(REVOCATION_PRUNE_BATCH_SIZE)
        ),
      pauseMs: REVOCATION_PRUNE_PAUSE_MS,
      failureMessage: "Failed to delete a batch of expired identity access token revocations on pruning"
    });
    if (gaveUp) {
      logger.error(
        `resource-cleanup: remove expired identity access token revocations completed with persistent errors after ${PRUNE_MAX_CONSECUTIVE_FAILURES} retries. Deleted ${deleted} revocations; some might not have been pruned.`
      );
      return deleted;
    }
    logger.info(
      `resource-cleanup: remove expired identity access token revocations completed. Deleted ${deleted} revocations.`
    );
    return deleted;
  }

  private async $renew({
    accessToken,
    clientCertificate
  }: {
    accessToken: string;
    clientCertificate?: string;
  }): Promise<{ accessToken: string; expiresIn: number; accessTokenMaxTTL: number }> {
    const token = AccessTokenClaims.assertCoreClaims(this.$verify(accessToken));
    AccessTokenClaims.assertCertificateBinding({ cnf: token.cnf, clientCertificate, messagePrefix: "Cannot renew" });
    this.$assertWithinLegacyMaxAge(token);
    const claims = await this.$resolveClaims(token);

    const usesSelector = { identityId: claims.identityId, tokenId: claims.tokenId };
    const [, existingRemaining] = await Promise.all([
      this.$assertNotRevoked(claims.revocationCheck(), "Cannot renew"),
      this.tokenUsesCache.findRemaining(usesSelector)
    ]);
    if (existingRemaining !== null && existingRemaining <= 0) {
      throw new AuthenticationRefusedError({ message: "Cannot renew exhausted access token" });
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const ttl = claims.ttlAt({ nowSeconds, ceilingSeconds: this.config.maxMachineIdentityTokenAgeSeconds });
    if (ttl <= 0) {
      throw new AuthenticationRefusedError({ message: "Cannot renew: identity access token has reached its max TTL" });
    }
    if (claims.hasUsesLimit() && existingRemaining === null) claims.assertNotExpired(nowSeconds);

    // The renewed JWT keeps the token id, so markers already apply; the counter is reseeded to what is left.
    const renewedToken = this.signer.sign(claims, ttl);
    if (claims.hasUsesLimit()) {
      await this.tokenUsesCache.setRemaining({
        ...usesSelector,
        usesRemaining: existingRemaining === null ? claims.numUsesLimit : Math.max(0, existingRemaining),
        ttlSeconds: AccessTokenClaims.usesCounterTtl(ttl)
      });
    }

    return { accessToken: renewedToken, expiresIn: ttl, accessTokenMaxTTL: claims.accessTokenMaxTTL };
  }

  private $verify(accessToken: string): TIdentityAccessTokenJwtPayload {
    const payload = this.signer.verify(accessToken);
    AccessTokenClaims.assertIdentityAccessToken(payload);
    return payload;
  }

  private $assertWithinLegacyMaxAge(token: TCoreTokenClaims): void {
    AccessTokenClaims.assertWithinLegacyMaxAge({
      exp: token.exp,
      enforcedAt: this.config.legacyAccessTokenExpirationEnforcedAt,
      maxAgeSeconds: this.config.maxMachineIdentityTokenAgeSeconds
    });
  }

  // A token signed before JWTs carried every claim always has a row; a revoked or missing one cannot be upgraded.
  private async $resolveClaims(token: TCoreTokenClaims): Promise<AccessTokenClaims> {
    if (AccessTokenClaims.hasFullClaims(token)) return AccessTokenClaims.fromFullClaims(token);

    const found = await this.accessTokenStore.findById(token.identityAccessTokenId);
    if (!found || found.token.isRevoked) throw new AuthenticationRefusedError({ message: UNKNOWN_TOKEN_MESSAGE });

    const scopeOrgId = found.token.scopeOrgId(found.identityOrgId);
    const org = await this.actorContextService.findActorOrg(scopeOrgId);
    if (!org) throw new AuthenticationRefusedError({ message: UNKNOWN_TOKEN_MESSAGE });

    return AccessTokenClaims.fromLegacyToken(token, {
      token: found.token,
      identityName: found.identityName,
      scopeOrgId,
      rootOrgId: org.rootOrgId,
      // The actor org reads an unset parent as the org itself; legacy tokens fall back to the root org instead.
      parentOrgId: org.parentOrgId === org.id ? org.rootOrgId : org.parentOrgId
    });
  }

  private $scopedMarker(identityId: string, scope: string): RevocationMarker {
    return RevocationMarker.forScope({
      identityId,
      scope,
      maxTokenAgeSeconds: this.config.maxMachineIdentityTokenAgeSeconds
    });
  }

  // A cached allow holds only while the identity's revocation version still matches, so one bump on revoke makes every
  // allow stale without storing the markers. A cached deny from a marker stands for its whole TTL, since a marker
  // outlives every token it blocks. Membership denies can be undone, so they are stamped and versioned like allows.
  // Redis failures fall back to Postgres and skip the cache write.
  private async $assertNotRevoked(token: TRevocationCheckedToken, prefix: TRevocationDenyMessagePrefix): Promise<void> {
    const { identityId } = token;
    let cacheAvailable = true;
    let cachedVersion: number | null = null;
    let cached: Awaited<ReturnType<TRevocationCache["findVersionAndVerdict"]>>["verdict"] = null;

    try {
      ({ version: cachedVersion, verdict: cached } = await this.revocationCache.findVersionAndVerdict(token));
    } catch (error) {
      cacheAvailable = false;
      logger.warn(error, `identity-revocation: verdict cache read failed, falling back to primary`);
    }

    const holdsForVersion = typeof cached?.v === "number" && cachedVersion !== null && cached.v === cachedVersion;
    if (cacheAvailable && cached) {
      if (cached.deny && (!RevocationMarker.isMembershipReason(cached.deny) || holdsForVersion)) {
        throw new AuthenticationRefusedError({ message: RevocationMarker.denyMessage(cached.deny, prefix) });
      }
      if (holdsForVersion) return;
    }

    // Resolved before the markers are read, so a revoke that bumps in between makes this allow stale.
    let versionForStamp: number | null = null;
    if (cacheAvailable) {
      try {
        versionForStamp = cachedVersion ?? (await this.revocationCache.seedVersion(identityId));
      } catch (error) {
        cacheAvailable = false;
        logger.warn(error, `identity-revocation: version resolve failed, falling back to primary`);
      }
    }

    const scopes = [token.clientSecretId, token.authMethod, token.orgId].filter((scope): scope is string =>
      Boolean(scope)
    );
    const markers = await this.revocationStore.findActiveForToken({ tokenId: token.tokenId, identityId, scopes });
    let denyReason = RevocationMarker.firstDenyReason(markers, token);

    // Only on a miss: after a version bump every live token rechecks its membership once.
    if (!denyReason && token.orgId) {
      const membership = await this.membershipService.findEffectiveOrgMembership({
        actor: Actor.identity(identityId),
        orgId: token.orgId
      });
      if (!membership) denyReason = RevocationDenyReason.OrgMembership;
      else if (!membership.isActive) denyReason = RevocationDenyReason.OrgMembershipInactive;
    }

    if (cacheAvailable) {
      try {
        if (denyReason && !RevocationMarker.isMembershipReason(denyReason)) {
          await this.revocationCache.putVerdict(token, { deny: denyReason });
        } else if (versionForStamp !== null) {
          await this.revocationCache.putVerdict(
            token,
            denyReason ? { deny: denyReason, v: versionForStamp } : { v: versionForStamp }
          );
        }
      } catch (error) {
        logger.warn(error, `identity-revocation: verdict cache write failed [identityId=${identityId}]`);
      }
    }

    if (denyReason) {
      throw new AuthenticationRefusedError({ message: RevocationMarker.denyMessage(denyReason, prefix) });
    }
  }
}
