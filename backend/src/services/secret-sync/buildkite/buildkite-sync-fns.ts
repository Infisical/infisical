/* eslint-disable no-await-in-loop */
import { isAxiosError } from "axios";

import { logger } from "@app/lib/logger";
import { buildkiteRequest, getBuildkiteErrorMessage, listBuildkiteItems } from "@app/services/app-connection/buildkite";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";

import { SecretSyncError } from "../secret-sync-errors";
import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";
import { TSecretSyncPayload } from "../secret-sync-payload";
import { TSecretMap } from "../secret-sync-types";
import {
  BUILDKITE_MAX_SECRET_VALUE_BYTES,
  BUILDKITE_SECRET_KEY_RULE,
  isValidBuildkiteSecretKey
} from "./buildkite-sync-constants";
import { TBuildkiteSecret, TBuildkiteSyncWithCredentials } from "./buildkite-sync-types";

type TExtendLockForWait = (waitMs: number) => Promise<void>;

type TBuildkiteRequestOptions = {
  waitOnRateLimit: true;
  beforeRateLimitWait?: (delayMs: number) => Promise<void>;
};

// A sync makes one request per secret, which a per-user limit of requests per minute stops long before the sync is done,
// so every request waits out the limit. The waits can add up to more than the sync's lock lasts, which would let another
// run of the same sync start beside this one, so the lock is extended before each wait. A sync that can't extend it may
// already be sharing the destination with another run, so it stops instead of waiting.
const getRequestOptions = (
  secretSync: TBuildkiteSyncWithCredentials,
  extendLockForWait?: TExtendLockForWait
): TBuildkiteRequestOptions => ({
  waitOnRateLimit: true,
  ...(extendLockForWait && {
    beforeRateLimitWait: async (delayMs: number) => {
      try {
        await extendLockForWait(delayMs);
      } catch (error) {
        logger.error(error, `Failed to extend Buildkite sync lock before a rate limit wait [syncId=${secretSync.id}]`);
        throw new SecretSyncError({
          message:
            "Stopped while waiting for Buildkite's API rate limit to reset, because another run of this sync may have started. The sync will be retried.",
          shouldRetry: true
        });
      }
    }
  })
});

const getSecretsPath = ({ destinationConfig: { organizationSlug, clusterId } }: TBuildkiteSyncWithCredentials) =>
  `/v2/organizations/${encodeURIComponent(organizationSlug)}/clusters/${encodeURIComponent(clusterId)}/secrets`;

const toSyncError = (error: unknown, message: string, secretKey?: string) => {
  if (error instanceof SecretSyncError) return error;

  const status = isAxiosError(error) ? error.response?.status : undefined;

  // Retrying a request Buildkite refused only delays the failure
  return new SecretSyncError({
    message: `${message}: ${getBuildkiteErrorMessage(error)}`,
    secretKey,
    shouldRetry: !(status && [400, 401, 403, 404, 422].includes(status))
  });
};

const listBuildkiteSecrets = async (secretSync: TBuildkiteSyncWithCredentials, options: TBuildkiteRequestOptions) => {
  try {
    return await listBuildkiteItems<TBuildkiteSecret>(
      secretSync.connection.credentials.apiToken,
      getSecretsPath(secretSync),
      options
    );
  } catch (error) {
    throw toSyncError(error, "Failed to list Buildkite secrets");
  }
};

const deleteBuildkiteSecret = async (
  secretSync: TBuildkiteSyncWithCredentials,
  options: TBuildkiteRequestOptions,
  secret: TBuildkiteSecret
) => {
  try {
    await buildkiteRequest(
      secretSync.connection.credentials.apiToken,
      { method: "DELETE", path: `${getSecretsPath(secretSync)}/${encodeURIComponent(secret.id)}` },
      options
    );
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 404) return;

    throw toSyncError(error, `Failed to delete Buildkite secret '${secret.key}'`, secret.key);
  }
};

const writeBuildkiteSecret = async (
  secretSync: TBuildkiteSyncWithCredentials,
  options: TBuildkiteRequestOptions,
  key: string,
  value: string,
  existing?: TBuildkiteSecret
) => {
  const secretsPath = getSecretsPath(secretSync);

  try {
    await buildkiteRequest(
      secretSync.connection.credentials.apiToken,
      existing
        ? { method: "PUT", path: `${secretsPath}/${encodeURIComponent(existing.id)}/value`, data: { value } }
        : { method: "POST", path: secretsPath, data: { key, value } },
      options
    );
  } catch (error) {
    throw toSyncError(error, `Failed to write Buildkite secret '${key}'`, key);
  }
};

const assertSecretsFitBuildkite = (secretMap: TSecretMap) => {
  const keys = Object.keys(secretMap);

  const invalidKeys = keys.filter((key) => !isValidBuildkiteSecretKey(key));
  if (invalidKeys.length) {
    throw new SecretSyncError({
      secretKey: invalidKeys[0],
      shouldRetry: false,
      message: `${invalidKeys.length} secret ${
        invalidKeys.length === 1 ? "key is" : "keys are"
      } not a valid Buildkite secret key: ${invalidKeys.join(", ")}. ${BUILDKITE_SECRET_KEY_RULE}`
    });
  }

  const keysByLowerCase = new Map<string, string[]>();
  keys.forEach((key) => {
    const group = keysByLowerCase.get(key.toLowerCase()) ?? [];
    keysByLowerCase.set(key.toLowerCase(), [...group, key]);
  });
  const sameKeys = [...keysByLowerCase.values()].find((group) => group.length > 1);
  if (sameKeys) {
    throw new SecretSyncError({
      secretKey: sameKeys[0],
      shouldRetry: false,
      message: `Secrets ${sameKeys.join(", ")} would be the same Buildkite secret, because Buildkite secret keys are case-insensitive. Rename all but one of them.`
    });
  }

  const oversizedKeys = keys.filter(
    (key) => Buffer.byteLength(secretMap[key].value, "utf8") > BUILDKITE_MAX_SECRET_VALUE_BYTES
  );
  if (oversizedKeys.length) {
    throw new SecretSyncError({
      secretKey: oversizedKeys[0],
      shouldRetry: false,
      message: `The value of ${oversizedKeys.join(", ")} is larger than the ${BUILDKITE_MAX_SECRET_VALUE_BYTES} bytes a Buildkite secret can hold.`
    });
  }
};

export const BuildkiteSyncFns = {
  async getSecrets(secretSync: TBuildkiteSyncWithCredentials): Promise<TSecretMap> {
    // Buildkite never returns a secret's value
    throw new Error(`${SECRET_SYNC_NAME_MAP[secretSync.destination]} does not support importing secrets.`);
  },

  async syncSecrets(
    secretSync: TBuildkiteSyncWithCredentials,
    payload: TSecretSyncPayload,
    extendLockForWait?: TExtendLockForWait
  ) {
    const secretMap = payload.flatten();
    const options = getRequestOptions(secretSync, extendLockForWait);
    const {
      environment,
      syncOptions: { disableSecretDeletion, keySchema }
    } = secretSync;

    // Checked before anything is written, so a run doesn't stop part way with a message naming only one key
    assertSecretsFitBuildkite(secretMap);

    const secrets = await listBuildkiteSecrets(secretSync, options);
    const isOwned = (secret: TBuildkiteSecret) => matchesSchema(secret.key, environment?.slug || "", keySchema);
    const isStale = (secret: TBuildkiteSecret) =>
      !disableSecretDeletion && isOwned(secret) && !Object.hasOwn(secretMap, secret.key);

    const secretsByKey = new Map(secrets.map((secret) => [secret.key, secret]));
    const secretsByLowerCaseKey = new Map(secrets.map((secret) => [secret.key.toLowerCase(), secret]));

    // A key that differs only in case from an existing secret can't be created until that secret is gone. If this sync
    // would delete it anyway, as after a secret is renamed in Infisical, it is deleted first; otherwise nothing is written.
    // A secret with an access policy is never replaced: a run that deleted it and then failed to create its replacement
    // would leave a retry with no record of the policy, and a secret without one can be read by every build in the cluster.
    const renamedSecrets: TBuildkiteSecret[] = [];
    const unmanagedConflicts: { key: string; existingKey: string }[] = [];
    const policyConflicts: { key: string; existingKey: string }[] = [];
    Object.keys(secretMap).forEach((key) => {
      const sameKeySecret = secretsByLowerCaseKey.get(key.toLowerCase());
      // Checked even for an empty value, which is never written: the stale secret deletion below would otherwise delete
      // a secret with a policy that the next sync with a value would recreate without one
      if (!sameKeySecret || sameKeySecret.key === key) return;

      const conflict = { key, existingKey: sameKeySecret.key };
      if (!isStale(sameKeySecret)) unmanagedConflicts.push(conflict);
      else if (sameKeySecret.policy) policyConflicts.push(conflict);
      else renamedSecrets.push(sameKeySecret);
    });

    const listConflicts = (conflicts: { key: string; existingKey: string }[]) =>
      conflicts.map(({ key, existingKey }) => `'${key}' (Buildkite has '${existingKey}')`).join(", ");

    if (unmanagedConflicts.length) {
      throw new SecretSyncError({
        secretKey: unmanagedConflicts[0].key,
        shouldRetry: false,
        message: `Buildkite secret keys are case-insensitive, and the cluster already has a secret this sync doesn't manage for ${listConflicts(
          unmanagedConflicts
        )}. Rename the secret in Infisical or delete it in Buildkite.`
      });
    }

    if (policyConflicts.length) {
      throw new SecretSyncError({
        secretKey: policyConflicts[0].key,
        shouldRetry: false,
        message: `Buildkite secret keys are case-insensitive, so renaming a secret by changing only its case replaces the Buildkite secret, and Infisical won't replace one with an access policy: ${listConflicts(
          policyConflicts
        )}. Change the key back in Infisical, or delete the old secret in Buildkite and add its policy to the new one after the next sync.`
      });
    }

    for (const secret of renamedSecrets) {
      await deleteBuildkiteSecret(secretSync, options, secret);
    }

    for (const [key, { value }] of Object.entries(secretMap)) {
      if (!value) {
        // Buildkite refuses a blank value
        logger.info(`Skipping Buildkite secret with no value [syncId=${secretSync.id}] [key=${key}]`);
        // eslint-disable-next-line no-continue
        continue;
      }

      await writeBuildkiteSecret(secretSync, options, key, value, secretsByKey.get(key));
    }

    const renamedIds = new Set(renamedSecrets.map(({ id }) => id));
    for (const secret of secrets) {
      if (isStale(secret) && !renamedIds.has(secret.id)) await deleteBuildkiteSecret(secretSync, options, secret);
    }
  },

  async removeSecrets(
    secretSync: TBuildkiteSyncWithCredentials,
    payload: TSecretSyncPayload,
    extendLockForWait?: TExtendLockForWait
  ) {
    const secretMap = payload.flatten();
    const options = getRequestOptions(secretSync, extendLockForWait);
    const secrets = await listBuildkiteSecrets(secretSync, options);

    for (const secret of secrets) {
      if (Object.hasOwn(secretMap, secret.key)) await deleteBuildkiteSecret(secretSync, options, secret);
    }
  }
};
