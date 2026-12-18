/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { AxiosError, isAxiosError } from "axios";
import pLimit from "p-limit";
import RE2 from "re2";

import { isRetryableRequestError, request } from "@app/lib/config/request";
import { chunkArray } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { VercelEnvironmentType, VercelSyncScope } from "./vercel-sync-enums";
import {
  DefaultVercelEnvType,
  TVercelSyncWithCredentials,
  VercelApiSecret,
  VercelSharedEnvVar
} from "./vercel-sync-types";

function isVercelDefaultEnvType(value: string): value is DefaultVercelEnvType {
  return Object.values(VercelEnvironmentType).map(String).includes(value);
}

const MAX_RETRIES = 5;
const RATE_LIMIT_DELAY_MS = 60000;
const MIN_RATE_LIMIT_DELAY_MS = 3000;
// Vercel gives every request in a burst the same Retry-After (the time left in its window), so the
// retries are spread over an extra 0-50% of it instead of all landing at the same instant.
const RATE_LIMIT_JITTER_RATIO = 0.5;
const ONGOING_UPDATE_DELAY_MS = 1000;
const WRITE_BATCH_SIZE = 100;
// A replaced variable is deleted before its replacement is written, so a failed create leaves those keys
// missing until the sync is retried. Replacing a few at a time keeps that to a few keys.
const REPLACEMENT_BATCH_SIZE = 10;
const PER_VARIABLE_CONCURRENCY = 5;
// Vercel rejects a shared env var update with more than 50 ids.
const SHARED_ENV_UPDATE_BATCH_SIZE = 50;
const SHARED_ENV_PAGE_SIZE = 50;
const SHARED_ENV_MAX_PAGES = 1000;

// Vercel answers with these codes when a request can never succeed as sent, so retrying only repeats the
// failure. The message shown to the user is the one Vercel returned.
// the env_size_too_large is a new set of errors that we are seeing, but are not documented yet but it happening in some cases
const NON_RETRYABLE_VERCEL_ERRORS = new Set(["bad_request", "env_key_invalid_characters", "envs_size_too_large"]);

const VERCEL_ENV_VAR_NAME_PATTERN = new RE2(/^[A-Za-z_][A-Za-z0-9_]*$/);

const VERCEL_ENV_VAR_NAME_RULE =
  "Vercel environment variable names can only contain letters, digits, and underscores, and can't start with a digit.";

// Checked before anything is written, so a bad name can't leave a sync half applied.
const assertVercelEnvVarNames = (names: string[]) => {
  const invalidNames = names.filter((name) => !VERCEL_ENV_VAR_NAME_PATTERN.test(name));
  if (!invalidNames.length) return;

  throw new SecretSyncError({
    secretKey: invalidNames[0],
    shouldRetry: false,
    message: `${VERCEL_ENV_VAR_NAME_RULE} Rename the secrets that failed this check: ${invalidNames
      .map((name) => `"${name}"`)
      .join(", ")}.`
  });
};

const sleep = async (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Retry-After is either seconds or an HTTP date. It can only shorten the base wait, never extend it,
// and never drop below the floor: 0 (or an already elapsed date) would otherwise retry every in-flight request at once.
const getRateLimitDelayMs = (error: AxiosError) => {
  const jitter = (delayMs: number) => delayMs + Math.random() * delayMs * RATE_LIMIT_JITTER_RATIO;

  const retryAfter = String(error.response?.headers?.["retry-after"] ?? "").trim();
  if (!retryAfter) return jitter(RATE_LIMIT_DELAY_MS);

  const seconds = Number(retryAfter);
  const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
  if (Number.isNaN(delayMs)) return jitter(RATE_LIMIT_DELAY_MS);

  return jitter(Math.min(Math.max(delayMs, MIN_RATE_LIMIT_DELAY_MS), RATE_LIMIT_DELAY_MS));
};

// Vercel isn't consistent about casing, e.g. BAD_REQUEST alongside envs_size_too_large.
const toVercelSyncError = (error: unknown, secretKey?: string) => {
  const vercelError = isAxiosError(error)
    ? (error.response?.data as { error?: { code?: unknown; message?: unknown } } | undefined)?.error
    : undefined;
  const code = String(vercelError?.code ?? "").toLowerCase();
  const isNonRetryable = NON_RETRYABLE_VERCEL_ERRORS.has(code);
  const message =
    isNonRetryable && typeof vercelError?.message === "string" && vercelError.message ? vercelError.message : undefined;

  return new SecretSyncError({ error, secretKey, shouldRetry: !isNonRetryable, message });
};

// Vercel locks a project's environment variables while it applies a write, and refuses a concurrent
// write to the same project with this code until the first one finishes.
const isOngoingUpdateError = (error: unknown) =>
  isAxiosError(error) &&
  error.response?.status === 400 &&
  (error.response.data as { error?: { code?: unknown } } | undefined)?.error?.code === "envs_ongoing_update";

const withVercelRetry = async <T>(fn: () => Promise<T>, attempt = 0): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (attempt >= MAX_RETRIES) throw error;

    if (isAxiosError(error) && error.response?.status === 429) {
      await sleep(getRateLimitDelayMs(error));
      return withVercelRetry(fn, attempt + 1);
    }
    if (isOngoingUpdateError(error)) {
      await sleep(ONGOING_UPDATE_DELAY_MS * (1 + Math.random() * 2));
      return withVercelRetry(fn, attempt + 1);
    }
    throw error;
  }
};

// The shared client retries a 429 on its own a few hundred milliseconds later, ignoring Retry-After, which
// multiplies every rate-limited call. withVercelRetry owns 429s here; the client keeps network and 5xx retries.
const vercelRequestConfig = (apiToken: string) => ({
  headers: {
    Authorization: `Bearer ${apiToken}`,
    "Accept-Encoding": "application/json"
  },
  "axios-retry": {
    retryCondition: (error: AxiosError) => error.response?.status !== 429 && isRetryableRequestError(error)
  }
});

type TVercelBatchFailure = {
  id?: string | null;
  error?: { code?: string; message?: string; envVarKey?: string };
};

// Batch endpoints accept every item they can and list the rest in `failed`. When nothing in the batch
// is accepted, Vercel answers 400 instead, with the same `failed` list.
const getBatchFailures = (error: unknown) => {
  if (!isAxiosError(error)) return undefined;
  const failed = (error.response?.data as { failed?: unknown } | undefined)?.failed;
  return Array.isArray(failed) && failed.length ? (failed as TVercelBatchFailure[]) : undefined;
};

const sendInBatches = async <T>(
  items: T[],
  batchSize: number,
  send: (batch: T[]) => Promise<{ data: { failed?: TVercelBatchFailure[] } }>,
  keyOf: (item: T) => string
) => {
  const failures: TVercelBatchFailure[] = [];

  for await (const batch of chunkArray(items, batchSize)) {
    try {
      const { data } = await withVercelRetry(() => send(batch));
      failures.push(...(data.failed ?? []));
    } catch (error) {
      const batchFailures = getBatchFailures(error);
      if (!batchFailures) throw toVercelSyncError(error, batch.length === 1 ? keyOf(batch[0]) : undefined);
      failures.push(...batchFailures);
    }
  }

  return failures;
};

// Failed items don't always name their key, so it's looked up by id.
const throwBatchFailures = (
  failures: TVercelBatchFailure[],
  { shouldRetry, action, keyById }: { shouldRetry: boolean; action?: string; keyById?: Map<string, string> }
) => {
  if (!failures.length) return;

  const [{ id, error }] = failures;
  const vercelMessage = error?.message || "Vercel rejected the request.";
  const message = action ? `Failed to ${action}: ${vercelMessage}` : vercelMessage;

  throw new SecretSyncError({
    secretKey: error?.envVarKey ?? (id ? keyById?.get(id) : undefined),
    shouldRetry,
    message: failures.length > 1 ? `${message} (${failures.length - 1} more failed)` : message
  });
};

// Vercel only returns a decrypted value when one variable is read at a time.
const decryptAll = <T extends { type: string }>(items: T[], decrypt: (item: T) => Promise<T>) => {
  const limit = pLimit(PER_VARIABLE_CONCURRENCY);
  return Promise.all(items.map((item) => (item.type === "encrypted" ? limit(() => decrypt(item)) : item)));
};

const getVercelSecretsWithRetries = async (
  secretSync: TVercelSyncWithCredentials,
  attempt = 0
): Promise<VercelApiSecret[]> => {
  const {
    destinationConfig,
    connection: {
      credentials: { apiToken }
    }
  } = secretSync;

  if (destinationConfig.scope !== VercelSyncScope.Project) {
    throw new SecretSyncError({
      message: "Invalid scope for Vercel secret sync",
      shouldRetry: false
    });
  }

  const params: { [key: string]: string } = {
    decrypt: "true",
    ...(destinationConfig.branch ? { gitBranch: destinationConfig.branch } : {})
  };
  try {
    const { data } = await request.get<{ envs: VercelApiSecret[] }>(
      `${IntegrationUrls.VERCEL_API_URL}/v9/projects/${destinationConfig.app}/env?teamId=${destinationConfig.teamId}`,
      {
        params,
        ...vercelRequestConfig(apiToken)
      }
    );
    return data.envs;
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 429 && attempt < MAX_RETRIES) {
      await sleep(getRateLimitDelayMs(error));
      return await getVercelSecretsWithRetries(secretSync, attempt + 1);
    }
    const syncError = toVercelSyncError(error);
    throw syncError.shouldRetry ? error : syncError;
  }
};

const getDecryptedVercelSecret = async (
  secretSync: TVercelSyncWithCredentials,
  secret: VercelApiSecret,
  attempt = 0
): Promise<VercelApiSecret> => {
  const {
    destinationConfig,
    connection: {
      credentials: { apiToken }
    }
  } = secretSync;

  if (destinationConfig.scope !== VercelSyncScope.Project) {
    throw new SecretSyncError({
      message: "Invalid scope for Vercel secret sync",
      shouldRetry: false
    });
  }

  const params: { [key: string]: string } = {
    decrypt: "true",
    ...(destinationConfig.branch ? { gitBranch: destinationConfig.branch } : {})
  };

  try {
    const { data: decryptedSecret } = await request.get(
      `${IntegrationUrls.VERCEL_API_URL}/v9/projects/${destinationConfig.app}/env/${secret.id}?teamId=${destinationConfig.teamId}`,
      {
        params,
        ...vercelRequestConfig(apiToken)
      }
    );

    return decryptedSecret as VercelApiSecret;
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 429 && attempt < MAX_RETRIES) {
      await sleep(getRateLimitDelayMs(error));
      return await getDecryptedVercelSecret(secretSync, secret, attempt + 1);
    }
    const syncError = toVercelSyncError(error, secret.key);
    throw syncError.shouldRetry ? error : syncError;
  }
};

// Values of encrypted records are only fetched when `decrypt` is set: syncing upserts values without
// comparing, so only imports need them all.
const getVercelSecrets = async (
  secretSync: TVercelSyncWithCredentials,
  { decrypt }: { decrypt: boolean } = { decrypt: true }
): Promise<VercelApiSecret[]> => {
  const { destinationConfig } = secretSync;

  const secrets = await getVercelSecretsWithRetries(secretSync);

  if (destinationConfig.scope !== VercelSyncScope.Project) {
    throw new SecretSyncError({
      message: "Invalid scope for Vercel secret sync",
      shouldRetry: false
    });
  }

  const filteredSecrets = secrets.filter((secret) => {
    if (!isVercelDefaultEnvType(destinationConfig.env)) {
      if (secret.customEnvironmentIds?.includes(destinationConfig.env)) {
        return true;
      }
      return false;
    }
    if (secret.target.includes(destinationConfig.env)) {
      // If it's preview environment with a branch specified
      if (
        destinationConfig.env === VercelEnvironmentType.Preview &&
        destinationConfig.branch &&
        secret.gitBranch &&
        secret.gitBranch !== destinationConfig.branch
      ) {
        return false;
      }
      return true;
    }
    return false;
  });

  if (!decrypt) return filteredSecrets;

  return decryptAll(filteredSecrets, (secret) => getDecryptedVercelSecret(secretSync, secret));
};

type ProjectDestinationConfig = Extract<
  TVercelSyncWithCredentials["destinationConfig"],
  { scope: VercelSyncScope.Project }
>;

// A project-scope record is "merged" when it covers more than just the sync's env.
const isProjectRecordMerged = (vercelSecret: VercelApiSecret) => {
  const totalScope = vercelSecret.target.length + (vercelSecret.customEnvironmentIds?.length ?? 0);
  return totalScope > 1;
};

// True when a record covers this sync's env at all (regardless of branch).
const projectRecordCoversSyncEnv = (vercelSecret: VercelApiSecret, destinationConfig: ProjectDestinationConfig) => {
  if (!isVercelDefaultEnvType(destinationConfig.env)) {
    return Boolean(vercelSecret.customEnvironmentIds?.includes(destinationConfig.env));
  }
  return vercelSecret.target.includes(destinationConfig.env);
};

// True when a record's scope overlaps this sync's conflict space: the same env, and for preview
// the same branch scope (both branch-agnostic, or the same gitBranch). Vercel keys its conflict
// space on (target, gitBranch), so a branch-agnostic and a branch-specific record for the same key
// coexist. A branch is only meaningful for preview; an empty-string branch is branch-agnostic.
const projectRecordMatchesSyncScope = (vercelSecret: VercelApiSecret, destinationConfig: ProjectDestinationConfig) => {
  if (!projectRecordCoversSyncEnv(vercelSecret, destinationConfig)) return false;

  if (destinationConfig.env === VercelEnvironmentType.Preview) {
    return (vercelSecret.gitBranch || undefined) === (destinationConfig.branch || undefined);
  }

  return true;
};

// The dedicated record this sync should update in place: a non-merged record whose scope matches.
const isProjectSecretOwnedByThisSync = (vercelSecret: VercelApiSecret, destinationConfig: ProjectDestinationConfig) =>
  !isProjectRecordMerged(vercelSecret) && projectRecordMatchesSyncScope(vercelSecret, destinationConfig);

// Upsert writes into the record whose (key, target or custom environment, gitBranch) matches. A record
// that also covers other environments is split: those keep the old value, and this sync's environment
// gets its own record. Only the value and type of the matched scope change.
const upsertProjectSecrets = async (
  apiToken: string,
  destinationConfig: ProjectDestinationConfig,
  items: { key: string; value: string; type: string; comment?: string }[]
) => {
  const isDefaultEnv = isVercelDefaultEnvType(destinationConfig.env);
  const scope = {
    target: isDefaultEnv ? [destinationConfig.env] : [],
    customEnvironmentIds: isDefaultEnv ? [] : [destinationConfig.env],
    ...(destinationConfig.env === VercelEnvironmentType.Preview && destinationConfig.branch
      ? { gitBranch: destinationConfig.branch }
      : {})
  };

  const failures = await sendInBatches(
    items,
    WRITE_BATCH_SIZE,
    (batch) =>
      request.post<{ failed?: TVercelBatchFailure[] }>(
        `${IntegrationUrls.VERCEL_API_URL}/v10/projects/${destinationConfig.app}/env?teamId=${destinationConfig.teamId}&upsert=true`,
        batch.map((item) => ({ ...item, ...scope })),
        vercelRequestConfig(apiToken)
      ),
    (item) => item.key
  );

  throwBatchFailures(failures, {
    shouldRetry: failures.some(
      (failure) => !NON_RETRYABLE_VERCEL_ERRORS.has(String(failure.error?.code ?? "").toLowerCase())
    )
  });
};

const deleteProjectSecrets = async (
  apiToken: string,
  destinationConfig: ProjectDestinationConfig,
  secrets: VercelApiSecret[]
) =>
  sendInBatches(
    secrets,
    WRITE_BATCH_SIZE,
    (batch) =>
      request
        .delete(
          `${IntegrationUrls.VERCEL_API_URL}/v1/projects/${destinationConfig.app}/env?teamId=${destinationConfig.teamId}`,
          { data: { ids: batch.map((secret) => secret.id) }, ...vercelRequestConfig(apiToken) }
        )
        .catch((error: unknown) => {
          // Vercel skips ids that no longer exist and answers 404 only when none of them do, so the
          // variables are already gone.
          if (isAxiosError(error) && error.response?.status === 404) return { data: {} };
          throw error;
        }),
    (secret) => secret.key
  );

// Only used for records an upsert can't write over (see syncSecrets), since Vercel takes one update at a time.
// The body starts from the record's own key, type and scope, so only what an item overrides changes.
const updateProjectSecrets = async (
  apiToken: string,
  destinationConfig: ProjectDestinationConfig,
  items: { secret: VercelApiSecret; changes: { value?: string; target?: string[]; customEnvironmentIds?: string[] } }[]
) => {
  const limit = pLimit(PER_VARIABLE_CONCURRENCY);
  await Promise.all(
    items.map(({ secret, changes }) =>
      limit(async () => {
        try {
          await withVercelRetry(() =>
            request.patch(
              `${IntegrationUrls.VERCEL_API_URL}/v9/projects/${destinationConfig.app}/env/${secret.id}?teamId=${destinationConfig.teamId}`,
              {
                ...(secret.type !== "sensitive" && { key: secret.key }),
                type: secret.type,
                target: secret.target,
                customEnvironmentIds: secret.customEnvironmentIds ?? [],
                ...(secret.gitBranch ? { gitBranch: secret.gitBranch } : {}),
                ...changes
              },
              vercelRequestConfig(apiToken)
            )
          );
        } catch (error) {
          throw toVercelSyncError(error, secret.key);
        }
      })
    )
  );
};

// ===== Team-scoped shared environment variable functions =====

type TeamDestinationConfig = Extract<TVercelSyncWithCredentials["destinationConfig"], { scope: VercelSyncScope.Team }>;

const sharedEnvUrl = (destinationConfig: TeamDestinationConfig, path = "") =>
  `${IntegrationUrls.VERCEL_API_URL}/v1/env${path}?teamId=${destinationConfig.teamId}`;

const setsEqual = (a: readonly string[] | undefined, b: readonly string[] | undefined) => {
  const av = a ?? [];
  const bv = b ?? [];
  if (av.length !== bv.length) return false;
  const bSet = new Set(bv);
  return av.every((v) => bSet.has(v));
};

// Ownership is by exact (target, projectId, applyToAllCustomEnvironments) scope match.
const isTeamSharedEnvVarOwnedByThisSync = (envVar: VercelSharedEnvVar, destinationConfig: TeamDestinationConfig) => {
  const effectiveTargets = destinationConfig.sensitive
    ? destinationConfig.targetEnvironments?.filter((env) => env !== VercelEnvironmentType.Development)
    : destinationConfig.targetEnvironments;

  return (
    setsEqual(envVar.target, effectiveTargets) &&
    setsEqual(envVar.projectId, destinationConfig.targetProjects) &&
    Boolean(envVar.applyToAllCustomEnvironments) === Boolean(destinationConfig.applyToAllCustomEnvironments)
  );
};

// True when an existing team shared env var overlaps the sync's scope in Vercel's conflict
// space: (target, applyToAllCustomEnvironments).
const teamVarOverlapsSyncScope = (envVar: VercelSharedEnvVar, destinationConfig: TeamDestinationConfig) => {
  const effectiveTargets =
    (destinationConfig.sensitive
      ? destinationConfig.targetEnvironments?.filter((env) => env !== VercelEnvironmentType.Development)
      : destinationConfig.targetEnvironments) ?? [];
  const effectiveTargetsSet = new Set<string>(effectiveTargets);

  const targetOverlap = (envVar.target ?? []).some((t) => effectiveTargetsSet.has(t));
  const applyAllOverlap =
    Boolean(envVar.applyToAllCustomEnvironments) && Boolean(destinationConfig.applyToAllCustomEnvironments);

  return targetOverlap || applyAllOverlap;
};

const listTeamSharedEnvVarsWithRetries = async (
  secretSync: TVercelSyncWithCredentials
): Promise<VercelSharedEnvVar[]> => {
  const {
    destinationConfig,
    connection: {
      credentials: { apiToken }
    }
  } = secretSync;

  if (destinationConfig.scope !== VercelSyncScope.Team) {
    throw new SecretSyncError({
      message: "Invalid scope for team-level Vercel secret sync",
      shouldRetry: false
    });
  }

  const envVarsById = new Map<string, VercelSharedEnvVar>();
  let boundary: { createdAt: number; ids: string[] } | undefined;

  for (let page = 0; page < SHARED_ENV_MAX_PAGES; page += 1) {
    // Pages are ordered by creation time and `until` excludes its own millisecond, while a batch create gives
    // many variables the same one. So each page asks up to and including the previous page's last millisecond
    // and excludes the variables already read there, which stays exact however many share it.
    const params = {
      limit: SHARED_ENV_PAGE_SIZE,
      ...(boundary ? { until: boundary.createdAt + 1, exclude_ids: boundary.ids.join(",") } : {})
    };
    let listResponse: { data: VercelSharedEnvVar[]; pagination?: { next: number | null } };
    try {
      // eslint-disable-next-line no-await-in-loop
      ({ data: listResponse } = await withVercelRetry(() =>
        request.get<{ data: VercelSharedEnvVar[]; pagination?: { next: number | null } }>(
          sharedEnvUrl(destinationConfig),
          { params, ...vercelRequestConfig(apiToken) }
        )
      ));
    } catch (error) {
      const syncError = toVercelSyncError(error);
      throw syncError.shouldRetry ? error : syncError;
    }

    const { data } = listResponse;
    for (const envVar of data) envVarsById.set(envVar.id, envVar);

    if (!listResponse.pagination?.next || !data.length) return [...envVarsById.values()];

    const lastCreatedAt = data[data.length - 1].createdAt ?? 0;
    const idsAtLastCreatedAt = data.filter((envVar) => envVar.createdAt === lastCreatedAt).map((envVar) => envVar.id);
    boundary = {
      createdAt: lastCreatedAt,
      ids: boundary?.createdAt === lastCreatedAt ? [...boundary.ids, ...idsAtLastCreatedAt] : idsAtLastCreatedAt
    };
  }

  logger.warn(
    { teamId: destinationConfig.teamId, count: envVarsById.size },
    `Vercel shared environment variable listing stopped after ${SHARED_ENV_MAX_PAGES} pages`
  );
  return [...envVarsById.values()];
};

const getDecryptedTeamSharedEnvVar = async (
  secretSync: TVercelSyncWithCredentials,
  envVar: VercelSharedEnvVar,
  attempt = 0
): Promise<VercelSharedEnvVar> => {
  const {
    destinationConfig,
    connection: {
      credentials: { apiToken }
    }
  } = secretSync;

  if (destinationConfig.scope !== VercelSyncScope.Team) {
    throw new SecretSyncError({
      message: "Invalid scope for team-level Vercel secret sync",
      shouldRetry: false
    });
  }

  try {
    const { data: decryptedEnvVar } = await request.get<VercelSharedEnvVar>(
      `${IntegrationUrls.VERCEL_API_URL}/v1/env/${envVar.id}?teamId=${destinationConfig.teamId}`,
      {
        ...vercelRequestConfig(apiToken)
      }
    );
    return decryptedEnvVar;
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 429 && attempt < MAX_RETRIES) {
      await sleep(getRateLimitDelayMs(error));
      return getDecryptedTeamSharedEnvVar(secretSync, envVar, attempt + 1);
    }
    const syncError = toVercelSyncError(error, envVar.key);
    throw syncError.shouldRetry ? error : syncError;
  }
};

const getTeamSharedEnvVars = async (secretSync: TVercelSyncWithCredentials): Promise<VercelSharedEnvVar[]> => {
  const envVars = await listTeamSharedEnvVarsWithRetries(secretSync);

  return decryptAll(envVars, (envVar) => getDecryptedTeamSharedEnvVar(secretSync, envVar));
};

const getOwnedTeamSharedEnvVars = async (secretSync: TVercelSyncWithCredentials): Promise<VercelSharedEnvVar[]> => {
  if (secretSync.destinationConfig.scope !== VercelSyncScope.Team) {
    throw new SecretSyncError({
      message: "Invalid scope for team-level Vercel secret sync",
      shouldRetry: false
    });
  }

  const teamDestinationConfig = secretSync.destinationConfig;
  const allSharedEnvVars = await getTeamSharedEnvVars(secretSync);
  return allSharedEnvVars.filter((envVar) => isTeamSharedEnvVarOwnedByThisSync(envVar, teamDestinationConfig));
};

// When sensitive is enabled, the Development environment is not supported by Vercel.
const getEffectiveTargetEnvironments = (destinationConfig: TeamDestinationConfig) =>
  destinationConfig.sensitive
    ? destinationConfig.targetEnvironments?.filter((env) => env !== VercelEnvironmentType.Development)
    : destinationConfig.targetEnvironments;

const assertSensitiveTeamSyncHasTarget = (destinationConfig: TeamDestinationConfig, secretKey: string) => {
  const effectiveTargetEnvironments = getEffectiveTargetEnvironments(destinationConfig);

  if (
    destinationConfig.sensitive &&
    !destinationConfig.applyToAllCustomEnvironments &&
    (!effectiveTargetEnvironments || effectiveTargetEnvironments.length === 0)
  ) {
    throw new SecretSyncError({
      message:
        "Marking secrets as sensitive in Vercel is not supported for development environments. Add another target environment or disable Sensitive.",
      secretKey,
      shouldRetry: false
    });
  }
};

const createTeamSharedEnvVars = async (
  apiToken: string,
  destinationConfig: TeamDestinationConfig,
  entries: { key: string; value: string }[]
) => {
  const effectiveTargetEnvironments = getEffectiveTargetEnvironments(destinationConfig);

  const failures = await sendInBatches(
    entries,
    WRITE_BATCH_SIZE,
    (batch) =>
      request.post<{ failed?: TVercelBatchFailure[] }>(
        sharedEnvUrl(destinationConfig),
        {
          evs: batch,
          type: destinationConfig.sensitive ? "sensitive" : "encrypted",
          ...(effectiveTargetEnvironments?.length ? { target: effectiveTargetEnvironments } : {}),
          ...(destinationConfig.targetProjects !== undefined ? { projectId: destinationConfig.targetProjects } : {}),
          applyToAllCustomEnvironments: Boolean(destinationConfig.applyToAllCustomEnvironments)
        },
        vercelRequestConfig(apiToken)
      ),
    (entry) => entry.key
  );

  throwBatchFailures(failures, { shouldRetry: false, action: "create shared env var" });
};

const updateTeamSharedEnvVars = async (
  apiToken: string,
  destinationConfig: TeamDestinationConfig,
  updates: { envVar: VercelSharedEnvVar; body: Record<string, unknown> }[],
  action: string
) => {
  const failures = await sendInBatches(
    updates,
    SHARED_ENV_UPDATE_BATCH_SIZE,
    (batch) =>
      request.patch<{ failed?: TVercelBatchFailure[] }>(
        sharedEnvUrl(destinationConfig),
        { updates: Object.fromEntries(batch.map(({ envVar, body }) => [envVar.id, body])) },
        vercelRequestConfig(apiToken)
      ),
    ({ envVar }) => envVar.key
  );

  throwBatchFailures(failures, {
    shouldRetry: false,
    action,
    keyById: new Map(updates.map(({ envVar }) => [envVar.id, envVar.key]))
  });
};

const deleteTeamSharedEnvVars = async (
  apiToken: string,
  destinationConfig: TeamDestinationConfig,
  envVars: VercelSharedEnvVar[]
) => {
  const failures = await sendInBatches(
    envVars,
    WRITE_BATCH_SIZE,
    (batch) =>
      request.delete<{ failed?: TVercelBatchFailure[] }>(sharedEnvUrl(destinationConfig), {
        data: { ids: batch.map((envVar) => envVar.id) },
        ...vercelRequestConfig(apiToken)
      }),
    (envVar) => envVar.key
  );

  // A variable that is already gone is what a delete wants.
  throwBatchFailures(
    failures.filter((failure) => failure.error?.code !== "id_not_found"),
    {
      shouldRetry: false,
      action: "delete shared env var",
      keyById: new Map(envVars.map((envVar) => [envVar.id, envVar.key]))
    }
  );
};

// Removing this sync's scope from a shared env var that overlaps it, keeping the original value and
// type for its remaining scopes. Returns undefined when nothing would remain, so the var is deleted instead.
const getTeamDetachUpdate = (envVar: VercelSharedEnvVar, destinationConfig: TeamDestinationConfig) => {
  const ourTargetsSet = new Set<string>(getEffectiveTargetEnvironments(destinationConfig) ?? []);

  // Vercel's conflict space for team shared env vars spans (key, target) and the
  // applyToAllCustomEnvironments flag — projectId is metadata about which projects see the
  // var on its scopes, not part of the conflict space.
  const newTarget = (envVar.target ?? []).filter((t) => !ourTargetsSet.has(t));

  // If our sync wants all-custom coverage and the existing var also has it, we must release
  // that claim on the existing var so our new dedicated record can take it.
  const newApplyAll = destinationConfig.applyToAllCustomEnvironments
    ? false
    : Boolean(envVar.applyToAllCustomEnvironments);

  if (newTarget.length === 0 && !newApplyAll) return undefined;

  return { target: newTarget, applyToAllCustomEnvironments: newApplyAll };
};

export const VercelSyncFns = {
  syncSecrets: async (secretSync: TVercelSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    assertVercelEnvVarNames(Object.keys(secretMap));
    const { apiToken } = secretSync.connection.credentials;
    if (secretSync.destinationConfig.scope === VercelSyncScope.Team) {
      const teamDestinationConfig = secretSync.destinationConfig;
      const allSharedEnvVars = await listTeamSharedEnvVarsWithRetries(secretSync);

      // Vercel allows multiple shared env var records with the same key when their
      // (target, applyToAllCustomEnvironments) scopes do not overlap. Group by key so we
      // don't lose siblings — a key-only Map would drop all but one and then any create or
      // scope-expanding patch would collide with the invisible sibling.
      const sharedEnvVarsByKey = new Map<string, VercelSharedEnvVar[]>();
      for (const envVar of allSharedEnvVars) {
        const arr = sharedEnvVarsByKey.get(envVar.key) ?? [];
        arr.push(envVar);
        sharedEnvVarsByKey.set(envVar.key, arr);
      }

      const detachUpdates: { envVar: VercelSharedEnvVar; body: Record<string, unknown> }[] = [];
      // Each create carries the records it replaces, which can only be deleted right before it is written.
      const creates: { key: string; value: string; replaced: VercelSharedEnvVar[] }[] = [];
      const deletesBeforeUpdate: VercelSharedEnvVar[] = [];
      const valueUpdates: { envVar: VercelSharedEnvVar; body: Record<string, unknown> }[] = [];
      const effectiveTargetEnvironments = getEffectiveTargetEnvironments(teamDestinationConfig);

      for (const [key, { value }] of Object.entries(secretMap)) {
        const records = sharedEnvVarsByKey.get(key) ?? [];
        const ownedRecord = records.find((r) => isTeamSharedEnvVarOwnedByThisSync(r, teamDestinationConfig));
        const conflictingRecords = records.filter(
          (r) => r.id !== ownedRecord?.id && teamVarOverlapsSyncScope(r, teamDestinationConfig)
        );

        // Detach our scope from any sibling that overlaps ours before any create/recreate —
        // including ahead of the sensitivity-flip delete+create branch, whose CREATE would
        // otherwise collide with the sibling.
        const replaced: VercelSharedEnvVar[] = [];
        for (const conflict of conflictingRecords) {
          const detachUpdate = getTeamDetachUpdate(conflict, teamDestinationConfig);
          if (detachUpdate) detachUpdates.push({ envVar: conflict, body: detachUpdate });
          else replaced.push(conflict);
        }

        assertSensitiveTeamSyncHasTarget(teamDestinationConfig, key);

        // Vercel refuses to change the type of a sensitive variable, so turning sensitive off deletes and
        // recreates it. Turning it on is a plain update.
        const turningSensitiveOff = ownedRecord?.type === "sensitive" && !teamDestinationConfig.sensitive;
        const turningSensitiveOn = ownedRecord && ownedRecord.type !== "sensitive" && teamDestinationConfig.sensitive;

        if (!ownedRecord || turningSensitiveOff) {
          creates.push({ key, value, replaced: ownedRecord ? [...replaced, ownedRecord] : replaced });
        } else {
          deletesBeforeUpdate.push(...replaced);
          valueUpdates.push({
            envVar: ownedRecord,
            body: {
              value,
              ...(turningSensitiveOn ? { type: "sensitive" } : {}),
              ...(effectiveTargetEnvironments !== undefined ? { target: effectiveTargetEnvironments } : {}),
              ...(teamDestinationConfig.targetProjects !== undefined
                ? { projectId: teamDestinationConfig.targetProjects }
                : {}),
              applyToAllCustomEnvironments: Boolean(teamDestinationConfig.applyToAllCustomEnvironments)
            }
          });
        }
      }

      await updateTeamSharedEnvVars(apiToken, teamDestinationConfig, detachUpdates, "detach scope from shared env var");
      for await (const batch of chunkArray(
        creates.filter(({ replaced }) => replaced.length),
        REPLACEMENT_BATCH_SIZE
      )) {
        await deleteTeamSharedEnvVars(
          apiToken,
          teamDestinationConfig,
          batch.flatMap(({ replaced }) => replaced)
        );
        await createTeamSharedEnvVars(
          apiToken,
          teamDestinationConfig,
          batch.map(({ key, value }) => ({ key, value }))
        );
      }
      await createTeamSharedEnvVars(
        apiToken,
        teamDestinationConfig,
        creates.filter(({ replaced }) => !replaced.length).map(({ key, value }) => ({ key, value }))
      );
      if (deletesBeforeUpdate.length) {
        await deleteTeamSharedEnvVars(apiToken, teamDestinationConfig, deletesBeforeUpdate);
      }
      await updateTeamSharedEnvVars(apiToken, teamDestinationConfig, valueUpdates, "update shared env var");

      if (secretSync.syncOptions.disableSecretDeletion) return;

      await deleteTeamSharedEnvVars(
        apiToken,
        teamDestinationConfig,
        allSharedEnvVars.filter(
          (envVar) =>
            isTeamSharedEnvVarOwnedByThisSync(envVar, teamDestinationConfig) &&
            !secretMap[envVar.key] &&
            matchesSchema(envVar.key, secretSync.environment?.slug || "", secretSync.syncOptions.keySchema)
        )
      );

      return;
    }

    const projectDestinationConfig = secretSync.destinationConfig;
    const vercelSecrets = await getVercelSecrets(secretSync, { decrypt: false });

    const ownedSecretsByKey = new Map(
      vercelSecrets
        .filter((vercelSecret) => isProjectSecretOwnedByThisSync(vercelSecret, projectDestinationConfig))
        .map((vercelSecret) => [vercelSecret.key, vercelSecret])
    );

    const typeFor = (owned: VercelApiSecret | undefined) => {
      if (projectDestinationConfig.sensitive) return "sensitive";
      // An existing plain record stays plain; a sensitive one becomes encrypted once sensitive is turned off.
      if (owned && owned.type !== "sensitive") return owned.type;
      return "encrypted";
    };

    // A record created through a Vercel integration (such as Infisical's old Vercel integration) carries its
    // configurationId, and an upsert refuses to write over it with "already exists". Those are updated by id,
    // or deleted and recreated when they must switch between sensitive and not, which an update can't do.
    // One that also covers other environments has this sync's environment detached from it instead, so the
    // others keep their value and the upsert gives this environment a record of its own.
    const integrationOwned = Object.keys(secretMap).flatMap((key) => {
      const owned = ownedSecretsByKey.get(key);
      return owned?.configurationId ? [owned] : [];
    });
    const replaced = integrationOwned.filter(
      (owned) => (owned.type === "sensitive") !== (typeFor(owned) === "sensitive")
    );
    const updatedById = integrationOwned.filter((owned) => !replaced.includes(owned));
    const sharedIntegrationRecords = vercelSecrets.filter(
      (vercelSecret) =>
        vercelSecret.configurationId &&
        vercelSecret.key in secretMap &&
        isProjectRecordMerged(vercelSecret) &&
        projectRecordMatchesSyncScope(vercelSecret, projectDestinationConfig)
    );
    // Both lose this environment's value before the upsert writes it again, so they're cleared a batch at a
    // time and rewritten before the next batch: a failed write leaves at most one batch of keys missing.
    const clearedBeforeUpsert = [
      ...replaced.map((secret) => ({ secret, detach: false })),
      ...sharedIntegrationRecords.map((secret) => ({ secret, detach: true }))
    ];
    const writtenSeparately = new Set([
      ...integrationOwned.map((owned) => owned.key),
      ...sharedIntegrationRecords.map((secret) => secret.key)
    ]);

    const toUpsertItem = (key: string) => {
      const owned = ownedSecretsByKey.get(key);
      // Upsert clears a comment it isn't sent.
      return {
        key,
        value: secretMap[key].value,
        type: typeFor(owned),
        ...(owned?.comment ? { comment: owned.comment } : {})
      };
    };

    for await (const batch of chunkArray(clearedBeforeUpsert, REPLACEMENT_BATCH_SIZE)) {
      await deleteProjectSecrets(
        apiToken,
        projectDestinationConfig,
        batch.filter(({ detach }) => !detach).map(({ secret }) => secret)
      );
      await updateProjectSecrets(
        apiToken,
        projectDestinationConfig,
        batch
          .filter(({ detach }) => detach)
          .map(({ secret }) => ({
            secret,
            changes: {
              target: secret.target.filter((env) => env !== projectDestinationConfig.env),
              customEnvironmentIds: (secret.customEnvironmentIds ?? []).filter(
                (id) => id !== projectDestinationConfig.env
              )
            }
          }))
      );
      await upsertProjectSecrets(
        apiToken,
        projectDestinationConfig,
        batch.map(({ secret }) => toUpsertItem(secret.key))
      );
    }

    await upsertProjectSecrets(
      apiToken,
      projectDestinationConfig,
      Object.keys(secretMap)
        .filter((key) => !writtenSeparately.has(key))
        .map(toUpsertItem)
    );

    // Sensitive values can't be read back, so those are always written.
    const currentValues = await decryptAll(updatedById, (secret) => getDecryptedVercelSecret(secretSync, secret));
    await updateProjectSecrets(
      apiToken,
      projectDestinationConfig,
      updatedById
        .filter((secret, i) => secret.type === "sensitive" || currentValues[i].value !== secretMap[secret.key].value)
        .map((secret) => ({ secret, changes: { value: secretMap[secret.key].value } }))
    );

    // Delete secrets if disableSecretDeletion is not set
    if (secretSync.syncOptions.disableSecretDeletion) return;

    // Only delete records this sync owns (its exact env/branch scope). This skips merged
    // multi-env rows — a delete would drop the whole record, not just our scope — and sibling
    // records on a different branch scope, which this sync doesn't manage.
    await deleteProjectSecrets(
      apiToken,
      projectDestinationConfig,
      vercelSecrets.filter(
        (vercelSecret) =>
          isProjectSecretOwnedByThisSync(vercelSecret, projectDestinationConfig) &&
          !secretMap[vercelSecret.key] &&
          matchesSchema(vercelSecret.key, secretSync.environment?.slug || "", secretSync.syncOptions.keySchema)
      )
    );
  },

  getSecrets: async (secretSync: TVercelSyncWithCredentials): Promise<TSecretMap> => {
    if (secretSync.destinationConfig.scope === VercelSyncScope.Team) {
      const sharedEnvVars = await getOwnedTeamSharedEnvVars(secretSync);
      return Object.fromEntries(sharedEnvVars.map((s) => [s.key, { value: s.value ?? "" }]));
    }

    const vercelSecrets = await getVercelSecrets(secretSync);
    return Object.fromEntries(vercelSecrets.map((s) => [s.key, { value: s.value ?? "" }]));
  },

  removeSecrets: async (secretSync: TVercelSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    const { apiToken } = secretSync.connection.credentials;
    if (secretSync.destinationConfig.scope === VercelSyncScope.Team) {
      const teamDestinationConfig = secretSync.destinationConfig;
      const sharedEnvVars = await listTeamSharedEnvVarsWithRetries(secretSync);

      await deleteTeamSharedEnvVars(
        apiToken,
        teamDestinationConfig,
        sharedEnvVars.filter(
          (envVar) => isTeamSharedEnvVarOwnedByThisSync(envVar, teamDestinationConfig) && envVar.key in secretMap
        )
      );

      return;
    }

    const vercelSecrets = await getVercelSecrets(secretSync, { decrypt: false });

    await deleteProjectSecrets(
      apiToken,
      secretSync.destinationConfig,
      vercelSecrets.filter((vercelSecret) => vercelSecret.key in secretMap)
    );
  }
};
