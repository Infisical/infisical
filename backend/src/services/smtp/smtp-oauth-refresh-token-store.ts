import { TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";

import { TSmtpOAuthRefreshTokenSeed, TSmtpOAuthRefreshTokenStore } from "./smtp-oauth";
import { TSmtpOAuthRefreshTokenDALFactory } from "./smtp-oauth-refresh-token-dal";

type TSmtpOAuthRefreshTokenStoreFactoryDep = {
  smtpOAuthRefreshTokenDAL: Pick<
    TSmtpOAuthRefreshTokenDALFactory,
    "findByFingerprint" | "save" | "deleteOthersUpdatedBefore"
  >;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  kmsRootKeyService: Pick<TKmsRootKeyService, "encryptWithRootKey" | "decryptWithRootKey">;
};

// has to outlast the whole exchange or a second pod could spend the same refresh token: the read and the save
// (up to 60s waiting for a connection plus the DAL query timeout each) and the token request with its retries (~60s)
const EXCHANGE_LOCK_TTL_MS = 240_000;
const EXCHANGE_LOCK_RETRY_DELAY_MS = 500;
const EXCHANGE_LOCK_RETRY_COUNT = 60;
// pods mid rolling deploy may still run on the previous SMTP_OAUTH_* values, so only drop a row after it sat idle
// this long
const REPLACED_TOKEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const fingerprintOf = ({ tokenUrl, clientId, refreshToken }: TSmtpOAuthRefreshTokenSeed) =>
  crypto.nativeCrypto
    .createHash("sha256")
    .update(JSON.stringify([tokenUrl, clientId, refreshToken]))
    .digest("hex");

// Keeps the newest refresh token in the db so restarts and other pods pick it up. Providers that rotate can revoke
// the old token right away, so only one pod exchanges at a time.
export const smtpOAuthRefreshTokenStoreFactory = ({
  smtpOAuthRefreshTokenDAL,
  keyStore,
  kmsRootKeyService
}: TSmtpOAuthRefreshTokenStoreFactoryDep): TSmtpOAuthRefreshTokenStore => {
  // rotated token we couldn't save. The stored one may already be revoked, so keep using this one and retry the
  // save on the next exchange
  let unsaved: { seedFingerprint: string; refreshToken: string } | undefined;

  const acquireLock = async (seedFingerprint: string) => {
    try {
      return await keyStore.acquireLock(
        [KeyStorePrefixes.SmtpOAuthRefreshLock(seedFingerprint)],
        EXCHANGE_LOCK_TTL_MS,
        {
          retryCount: EXCHANGE_LOCK_RETRY_COUNT,
          retryDelay: EXCHANGE_LOCK_RETRY_DELAY_MS
        }
      );
    } catch (err) {
      logger.error(err, "Failed to acquire the SMTP OAuth refresh lock");
      throw new Error(
        "Could not refresh the SMTP OAuth access token because another Infisical instance is still refreshing it, or Redis is unreachable."
      );
    }
  };

  const currentRefreshToken = async (seedFingerprint: string, seed: TSmtpOAuthRefreshTokenSeed) => {
    if (unsaved?.seedFingerprint === seedFingerprint) return unsaved.refreshToken;
    const stored = await smtpOAuthRefreshTokenDAL.findByFingerprint(seedFingerprint);
    return stored
      ? (await kmsRootKeyService.decryptWithRootKey()(stored.encryptedRefreshToken)).toString("utf8")
      : seed.refreshToken;
  };

  const save = async (seedFingerprint: string, refreshToken: string) => {
    try {
      await smtpOAuthRefreshTokenDAL.save(
        seedFingerprint,
        kmsRootKeyService.encryptWithRootKey()(Buffer.from(refreshToken, "utf8"))
      );
      unsaved = undefined;
    } catch (err) {
      unsaved = { seedFingerprint, refreshToken };
      logger.error(
        err,
        "Failed to save the rotated SMTP OAuth refresh token. This instance keeps using it, but other instances and a restart may need a new SMTP_OAUTH_REFRESH_TOKEN."
      );
      return;
    }
    // not awaited, the cleanup has no reason to hold the lock
    void smtpOAuthRefreshTokenDAL
      .deleteOthersUpdatedBefore(seedFingerprint, new Date(Date.now() - REPLACED_TOKEN_RETENTION_MS))
      .catch((err) => logger.error(err, "Failed to delete replaced SMTP OAuth refresh tokens"));
  };

  const exchange: TSmtpOAuthRefreshTokenStore["exchange"] = async (seed, exchangeFn) => {
    const seedFingerprint = fingerprintOf(seed);
    const lock = await acquireLock(seedFingerprint);
    try {
      const refreshToken = await currentRefreshToken(seedFingerprint, seed);
      const { value, nextRefreshToken } = await exchangeFn(refreshToken);
      const newest = nextRefreshToken ?? refreshToken;
      if (newest !== refreshToken || unsaved) await save(seedFingerprint, newest);
      return value;
    } finally {
      await lock.release().catch((err) => logger.error(err, "Failed to release the SMTP OAuth refresh lock"));
    }
  };

  return { exchange };
};
