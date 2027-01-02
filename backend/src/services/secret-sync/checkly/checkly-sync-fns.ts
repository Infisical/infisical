import { RuleViolationError } from "@app/domains/lib/errors";
import { ChecklyClient, TChecklyVariable } from "@app/domains/platform/app-connections/ce/module";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";

import { SecretSyncError } from "../secret-sync-errors";
import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";
import { TSecretSyncPayload } from "../secret-sync-payload";
import { TChecklySyncWithCredentials } from "./checkly-sync-types";

type TGroupVariable = { key: string; value: string; locked?: boolean };

const runSequentially = async <T>(items: readonly T[], action: (item: T) => Promise<void>): Promise<void> =>
  items.reduce(async (previous, item) => {
    await previous;
    await action(item);
  }, Promise.resolve());

const withSecretKey = async (secretKey: string, action: () => Promise<unknown>) => {
  try {
    await action();
  } catch (error) {
    throw new SecretSyncError({ error, secretKey });
  }
};

const listAccountVariables = async (client: ChecklyClient, accountId: string): Promise<TChecklyVariable[]> => {
  try {
    return await client.listAllVariables(accountId);
  } catch (error) {
    if (error instanceof RuleViolationError) {
      throw new SecretSyncError({ error, message: error.message, shouldRetry: false });
    }
    throw error;
  }
};

const syncCheckGroupSecrets = async (
  secretSync: TChecklySyncWithCredentials,
  payload: TSecretSyncPayload,
  client: ChecklyClient,
  groupId: string
) => {
  const secretMap = payload.flatten();
  const {
    environment,
    destinationConfig: { accountId },
    syncOptions: { disableSecretDeletion, keySchema }
  } = secretSync;

  const existing = await client.getCheckGroupEnvironmentVariables(accountId, groupId);
  const updated = new Map<string, TGroupVariable>(existing.map((variable) => [variable.key, variable]));

  Object.entries(secretMap).forEach(([key, entry]) => {
    if (entry.value.trim() === "") {
      if (!disableSecretDeletion) updated.delete(key);
      return;
    }

    updated.set(key, { key, value: entry.value, locked: true });
  });

  if (!disableSecretDeletion) {
    existing.forEach(({ key }) => {
      if (matchesSchema(key, environment?.slug || "", keySchema) && !Object.hasOwn(secretMap, key)) {
        updated.delete(key);
      }
    });
  }

  try {
    await client.updateCheckGroupEnvironmentVariables(accountId, groupId, [...updated.values()]);
  } catch (error) {
    if (error instanceof SecretSyncError) throw error;

    throw new SecretSyncError({ error, secretKey: "group_update" });
  }
};

const syncGlobalVariables = async (
  secretSync: TChecklySyncWithCredentials,
  payload: TSecretSyncPayload,
  client: ChecklyClient
) => {
  const secretMap = payload.flatten();
  const {
    environment,
    destinationConfig: { accountId },
    syncOptions: { disableSecretDeletion, keySchema }
  } = secretSync;

  const existing = await listAccountVariables(client, accountId);

  await runSequentially(Object.entries(secretMap), ([key, entry]) =>
    withSecretKey(key, async () => {
      if (entry.value.trim() === "") {
        if (!disableSecretDeletion) await client.deleteVariable(accountId, { key });
        return;
      }

      await client.upsertVariable(accountId, { key, value: entry.value, secret: true, locked: true });
    })
  );

  if (disableSecretDeletion) return;

  const staleKeys = existing
    .map(({ key }) => key)
    .filter((key) => matchesSchema(key, environment?.slug || "", keySchema) && !Object.hasOwn(secretMap, key));

  await runSequentially(staleKeys, (key) => withSecretKey(key, () => client.deleteVariable(accountId, { key })));
};

const removeCheckGroupSecrets = async (
  secretSync: TChecklySyncWithCredentials,
  payload: TSecretSyncPayload,
  client: ChecklyClient,
  groupId: string
) => {
  const secretMap = payload.flatten();
  const { accountId } = secretSync.destinationConfig;

  const existing = await client.getCheckGroupEnvironmentVariables(accountId, groupId);
  const remaining = existing.filter(({ key }) => !Object.hasOwn(secretMap, key));

  try {
    await client.updateCheckGroupEnvironmentVariables(accountId, groupId, remaining);
  } catch (error) {
    throw new SecretSyncError({ error, secretKey: "group_remove" });
  }
};

const removeGlobalVariables = async (
  secretSync: TChecklySyncWithCredentials,
  payload: TSecretSyncPayload,
  client: ChecklyClient
) => {
  const secretMap = payload.flatten();
  const { accountId } = secretSync.destinationConfig;

  const existing = await listAccountVariables(client, accountId);
  const syncedKeys = existing.map(({ key }) => key).filter((key) => Object.hasOwn(secretMap, key));

  await runSequentially(syncedKeys, (key) => withSecretKey(key, () => client.deleteVariable(accountId, { key })));
};

export const ChecklySyncFns = {
  async getSecrets(secretSync: TChecklySyncWithCredentials) {
    throw new Error(`${SECRET_SYNC_NAME_MAP[secretSync.destination]} does not support importing secrets.`);
  },

  async syncSecrets(secretSync: TChecklySyncWithCredentials, payload: TSecretSyncPayload) {
    const client = new ChecklyClient(secretSync.connection);
    const { groupId } = secretSync.destinationConfig;

    if (groupId) {
      await syncCheckGroupSecrets(secretSync, payload, client, groupId);
      return;
    }

    await syncGlobalVariables(secretSync, payload, client);
  },

  async removeSecrets(secretSync: TChecklySyncWithCredentials, payload: TSecretSyncPayload) {
    const client = new ChecklyClient(secretSync.connection);
    const { groupId } = secretSync.destinationConfig;

    if (groupId) {
      await removeCheckGroupSecrets(secretSync, payload, client, groupId);
      return;
    }

    await removeGlobalVariables(secretSync, payload, client);
  }
};
