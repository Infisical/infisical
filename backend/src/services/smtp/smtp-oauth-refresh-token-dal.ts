import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";

export type TSmtpOAuthRefreshTokenDALFactory = ReturnType<typeof smtpOAuthRefreshTokenDALFactory>;

// the store runs these while holding the refresh lock, so they can't be allowed to hang past its lease
const QUERY_TIMEOUT_MS = 20_000;

export const smtpOAuthRefreshTokenDALFactory = (db: TDbClient) => {
  // primary on purpose: a lagging replica could return a refresh token that was already rotated
  const findByFingerprint = async (seedFingerprint: string) => {
    try {
      return await db(TableName.SmtpOAuthRefreshToken)
        .where({ seedFingerprint })
        .first()
        .timeout(QUERY_TIMEOUT_MS, { cancel: true });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find SMTP OAuth refresh token" });
    }
  };

  const save = async (seedFingerprint: string, encryptedRefreshToken: Buffer) => {
    try {
      await db(TableName.SmtpOAuthRefreshToken)
        .insert({ seedFingerprint, encryptedRefreshToken })
        .onConflict("seedFingerprint")
        .merge(["encryptedRefreshToken"])
        .timeout(QUERY_TIMEOUT_MS, { cancel: true });
    } catch (error) {
      throw new DatabaseError({ error, name: "Save SMTP OAuth refresh token" });
    }
  };

  const deleteOthersUpdatedBefore = async (seedFingerprint: string, updatedBefore: Date) => {
    try {
      await db(TableName.SmtpOAuthRefreshToken)
        .whereNot({ seedFingerprint })
        .where("updatedAt", "<", updatedBefore)
        .delete()
        .timeout(QUERY_TIMEOUT_MS, { cancel: true });
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete replaced SMTP OAuth refresh tokens" });
    }
  };

  return { findByFingerprint, save, deleteOthersUpdatedBefore };
};
