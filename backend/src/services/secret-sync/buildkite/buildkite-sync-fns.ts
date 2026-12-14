/* eslint-disable no-await-in-loop */
import { isAxiosError } from "axios";

import {
  buildkiteRequest,
  getBuildkiteErrorMessage,
  listBuildkiteItems,
  TBuildkiteRequestOptions
} from "@app/domains/platform/app-connections/ce/module";
import { logger } from "@app/lib/logger";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";

import { SecretSyncError } from "../secret-sync-errors";
import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";
import { TSecretSyncPayload } from "../secret-sync-payload";
import { TExtendSyncLockForWait, TSecretMap } from "../secret-sync-types";
import {
  BUILDKITE_MAX_SECRET_VALUE_BYTES,
  BUILDKITE_SECRET_KEY_RULE,
  isValidBuildkiteSecretKey
} from "./buildkite-sync-constants";
import { TBuildkiteSecret, TBuildkiteSyncWithCredentials } from "./buildkite-sync-types";

// A sync makes one request per secret, so it always waits out the per-user rate limit, extending its lock before each
// wait. A sync that can't extend the lock may already share the destination with another run, so it stops instead.
const getRequestOptions = (
  secretSync: TBuildkiteSyncWithCredentials,
  extendLockForWait?: TExtendSyncLockForWait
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

// A build can read the secret when any rule matches, so one rule per pipeline allows each of them. Sorted, so the same
// selection always gives the same text to compare with the policy Buildkite returns.
const getAccessPolicy = ({ destinationConfig: { pipelines } }: TBuildkiteSyncWithCredentials) =>
  pipelines?.length
    ? [...new Set(pipelines.map(({ id }) => id))]
        .sort()
        .map((id) => `- pipeline_id: "${id}"`)
        .join("\n")
    : undefined;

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
  policy?: string,
  existing?: TBuildkiteSecret
) => {
  const secretsPath = getSecretsPath(secretSync);

  try {
    await buildkiteRequest(
      secretSync.connection.credentials.apiToken,
      existing
        ? { method: "PUT", path: `${secretsPath}/${encodeURIComponent(existing.id)}/value`, data: { value } }
        : { method: "POST", path: secretsPath, data: { key, value, policy } },
      options
    );
  } catch (error) {
    throw toSyncError(error, `Failed to write Buildkite secret '${key}'`, key);
  }
};

// shortcut: compares the policy text, so a policy Buildkite stores reformatted is rewritten on every run; parse both as
// YAML if that happens.
const applyBuildkiteSecretPolicy = async (
  secretSync: TBuildkiteSyncWithCredentials,
  options: TBuildkiteRequestOptions,
  secret: TBuildkiteSecret,
  policy?: string
) => {
  if (!policy || secret.policy?.trim() === policy) return;

  try {
    await buildkiteRequest(
      secretSync.connection.credentials.apiToken,
      { method: "PUT", path: `${getSecretsPath(secretSync)}/${encodeURIComponent(secret.id)}`, data: { policy } },
      options
    );
  } catch (error) {
    throw toSyncError(error, `Failed to set the access policy of Buildkite secret '${secret.key}'`, secret.key);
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
    extendLockForWait?: TExtendSyncLockForWait
  ) {
    const secretMap = payload.flatten();
    const options = getRequestOptions(secretSync, extendLockForWait);
    const policy = getAccessPolicy(secretSync);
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

    // Buildkite keys are case-insensitive, so a key renamed only in case can't be created until the old secret is gone.
    // Unless the sync sets its own policy, a secret with an access policy is never replaced: if the create failed after
    // the delete, the retry would have no record of the policy and would create a secret every build in the cluster can
    // read.
    const renamedSecrets: TBuildkiteSecret[] = [];
    const unmanagedConflicts: { key: string; existingKey: string }[] = [];
    const policyConflicts: { key: string; existingKey: string }[] = [];
    Object.keys(secretMap).forEach((key) => {
      const sameKeySecret = secretsByLowerCaseKey.get(key.toLowerCase());
      // Also for an empty value, or the stale secret deletion below would delete a secret with a policy
      if (!sameKeySecret || sameKeySecret.key === key) return;

      const conflict = { key, existingKey: sameKeySecret.key };
      if (!isStale(sameKeySecret)) unmanagedConflicts.push(conflict);
      else if (sameKeySecret.policy && !policy) policyConflicts.push(conflict);
      else renamedSecrets.push(sameKeySecret);
    });

    const listConflicts = (conflicts: { key: string; existingKey: string }[]) =>
      conflicts.map(({ key, existingKey }) => `'${key}' (Buildkite has '${existingKey}')`).join(", ");

    if (unmanagedConflicts.length) {
      throw new SecretSyncError({
        secretKey: unmanagedConflicts[0].key,
        shouldRetry: false,
        message: `Buildkite secret keys are case-insensitive, and the cluster already has a secret with the same key in a different case that this sync can't delete, because the key doesn't match the sync's key schema or secret deletion is turned off: ${listConflicts(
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
      const existing = secretsByKey.get(key);
      // Before the value, so a new value never reaches a pipeline the policy excludes. Also when the value is empty,
      // because Buildkite then keeps the old value, which those pipelines could otherwise still read.
      if (existing) await applyBuildkiteSecretPolicy(secretSync, options, existing, policy);

      if (!value) {
        // Buildkite refuses a blank value
        logger.info(`Skipping Buildkite secret with no value [syncId=${secretSync.id}] [key=${key}]`);
        // eslint-disable-next-line no-continue
        continue;
      }

      await writeBuildkiteSecret(secretSync, options, key, value, policy, existing);
    }

    const renamedIds = new Set(renamedSecrets.map(({ id }) => id));
    for (const secret of secrets) {
      if (isStale(secret) && !renamedIds.has(secret.id)) await deleteBuildkiteSecret(secretSync, options, secret);
    }
  },

  async removeSecrets(
    secretSync: TBuildkiteSyncWithCredentials,
    payload: TSecretSyncPayload,
    extendLockForWait?: TExtendSyncLockForWait
  ) {
    const secretMap = payload.flatten();
    const options = getRequestOptions(secretSync, extendLockForWait);
    const secrets = await listBuildkiteSecrets(secretSync, options);

    for (const secret of secrets) {
      if (Object.hasOwn(secretMap, secret.key)) await deleteBuildkiteSecret(secretSync, options, secret);
    }
  }
};
