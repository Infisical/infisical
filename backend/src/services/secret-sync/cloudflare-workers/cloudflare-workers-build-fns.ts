import { AxiosError } from "axios";

import { CloudflareClient, TCloudflareWorkersBuildTrigger } from "@app/domains/platform/app-connections/ce/module";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { CloudflareWorkersVariableType } from "./cloudflare-workers-constants";
import { throwOnCloudflareRequestError, validateCloudflareResponse } from "./cloudflare-workers-errors";
import { TCloudflareWorkersSyncWithCredentials } from "./cloudflare-workers-types";

// A sync owns only the build variables of its own type, so a secret sync and a text sync can share a trigger.

type TBuildContext = {
  client: CloudflareClient;
  scriptId: string;
  triggerId: string;
  isSecret: boolean;
};

const $throwBuildRequestError = (ctx: TBuildContext, err: unknown, secretKey?: string): never => {
  if (err instanceof AxiosError) {
    const status = err.response?.status;

    if (status === 404) {
      throw new SecretSyncError({
        message: `Cloudflare has no Workers Builds trigger with ID '${ctx.triggerId}' on Worker '${ctx.scriptId}'. It may have been deleted. Select another build trigger and sync again.`,
        error: err,
        secretKey,
        shouldRetry: false
      });
    }

    if (status === 401 || status === 403) {
      throw new SecretSyncError({
        message:
          "Cloudflare refused access to the Worker's Workers Builds configuration. The connection's API token needs the Workers Builds Configuration Edit permission, and must be a user API token: Cloudflare rejects account-owned tokens on Workers Builds.",
        error: err,
        secretKey,
        shouldRetry: false
      });
    }
  }

  return throwOnCloudflareRequestError(err, secretKey);
};

const $getContext = async (secretSync: TCloudflareWorkersSyncWithCredentials): Promise<TBuildContext> => {
  const {
    connection,
    destinationConfig: { scriptId, triggerId, variableType = CloudflareWorkersVariableType.Secret }
  } = secretSync;

  if (!triggerId) {
    throw new SecretSyncError({
      message: "This sync's scope is build but it has no build trigger. Select a build trigger and sync again.",
      shouldRetry: false
    });
  }

  const ctx: TBuildContext = {
    client: new CloudflareClient(connection),
    scriptId,
    triggerId,
    isSecret: variableType === CloudflareWorkersVariableType.Secret
  };

  // The build variable endpoints take only the trigger ID, so without this a sync whose Worker was changed would
  // keep writing to, and deleting from, another Worker's trigger.
  let triggers: TCloudflareWorkersBuildTrigger[];
  try {
    triggers = await ctx.client.listWorkersBuildTriggers(scriptId);
  } catch (err) {
    return $throwBuildRequestError(ctx, err);
  }

  if (!triggers.some((trigger) => trigger.id === triggerId)) {
    throw new SecretSyncError({
      message: `Worker '${scriptId}' has no Workers Builds trigger with ID '${triggerId}'. The trigger may have been deleted or may belong to another Worker. Select one of this Worker's build triggers and sync again.`,
      shouldRetry: false
    });
  }

  return ctx;
};

const $listVariables = async (ctx: TBuildContext) => {
  try {
    return await ctx.client.listWorkersBuildVariables(ctx.triggerId);
  } catch (err) {
    return $throwBuildRequestError(ctx, err);
  }
};

const $deleteVariables = async (ctx: TBuildContext, keys: string[]) => {
  // Cloudflare deletes build variables one at a time.
  for await (const key of keys) {
    try {
      const data = await ctx.client.deleteWorkersBuildVariable(ctx.triggerId, key);
      validateCloudflareResponse(data);
    } catch (err) {
      if (err instanceof SecretSyncError) throw err;
      $throwBuildRequestError(ctx, err, key);
    }
  }
};

// Both maps come from JSON, so a name like "constructor" must not match a property every object inherits.
const $has = (map: object, key: string) => Object.hasOwn(map, key);

const $isManaged = (secretSync: TCloudflareWorkersSyncWithCredentials, key: string) =>
  matchesSchema(key, secretSync.environment?.slug || "", secretSync.syncOptions.keySchema);

export const syncBuildVariables = async (secretSync: TCloudflareWorkersSyncWithCredentials, secretMap: TSecretMap) => {
  const ctx = await $getContext(secretSync);
  const existing = await $listVariables(ctx);

  // Turning a secret into a plain variable would show its value in the dashboard, and the reverse would hide a
  // value someone set to be readable, so the sync fails rather than change a variable's type.
  const conflicts = Object.keys(secretMap).filter(
    (key) => $has(existing, key) && existing[key].is_secret !== ctx.isSecret
  );
  if (conflicts.length > 0) {
    throw new SecretSyncError({
      message: `The following secrets already exist on the Workers Builds trigger as ${ctx.isSecret ? "plain text build variables" : "build secrets"}: ${conflicts.join(", ")}. Infisical doesn't change a variable's type, so nothing was synced. Delete them in Cloudflare or change the sync's variable type, then sync again.`,
      shouldRetry: false
    });
  }

  const entries = Object.entries(secretMap);
  if (entries.length > 0) {
    const variables = Object.fromEntries(entries.map(([key, { value }]) => [key, { value, is_secret: ctx.isSecret }]));

    try {
      const data = await ctx.client.updateWorkersBuildVariables(ctx.triggerId, variables);
      validateCloudflareResponse(data);
    } catch (err) {
      if (err instanceof SecretSyncError) throw err;
      $throwBuildRequestError(ctx, err);
    }
  }

  if (secretSync.syncOptions.disableSecretDeletion) return;

  const toDelete = Object.entries(existing)
    .filter(
      ([key, variable]) => variable.is_secret === ctx.isSecret && !$has(secretMap, key) && $isManaged(secretSync, key)
    )
    .map(([key]) => key);

  await $deleteVariables(ctx, toDelete);
};

export const removeBuildVariables = async (
  secretSync: TCloudflareWorkersSyncWithCredentials,
  secretMap: TSecretMap
) => {
  const ctx = await $getContext(secretSync);
  const existing = await $listVariables(ctx);

  const toDelete = Object.entries(existing)
    .filter(
      ([key, variable]) => variable.is_secret === ctx.isSecret && $has(secretMap, key) && $isManaged(secretSync, key)
    )
    .map(([key]) => key);

  await $deleteVariables(ctx, toDelete);
};
