/* eslint-disable no-continue */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */

import { TSupabaseSecret, SupabaseClient } from "@app/domains/platform/app-connections/ce/module";
import { chunkArray } from "@app/lib/fn";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";

import { SecretSyncError } from "../secret-sync-errors";
import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";
import { TSecretSyncPayload } from "../secret-sync-payload";
import { TSupabaseSyncWithCredentials } from "./supabase-sync-types";

const SUPABASE_INTERNAL_SECRETS = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_DB_URL"];

export const SupabaseSyncFns = {
  async getSecrets(secretSync: TSupabaseSyncWithCredentials) {
    throw new Error(`${SECRET_SYNC_NAME_MAP[secretSync.destination]} does not support importing secrets.`);
  },

  async syncSecrets(secretSync: TSupabaseSyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const {
      environment,
      syncOptions: { disableSecretDeletion, keySchema }
    } = secretSync;
    const config = secretSync.destinationConfig;

    const variables = await new SupabaseClient(secretSync.connection).getVariables(config.projectId);

    const supabaseSecrets = new Map(variables!.map((variable) => [variable.name, variable]));

    const toCreate: TSupabaseSecret[] = [];

    for (const key of Object.keys(secretMap)) {
      const variable: TSupabaseSecret = { name: key, value: secretMap[key].value ?? "" };
      toCreate.push(variable);
    }

    for await (const batch of chunkArray(toCreate, 100)) {
      try {
        await new SupabaseClient(secretSync.connection).createVariables(config.projectId, ...batch);
      } catch (error) {
        throw new SecretSyncError({
          error,
          secretKey: batch[0].name // Use the first key in the batch for error reporting
        });
      }
    }

    if (disableSecretDeletion) return;

    const toDelete: string[] = [];

    for (const key of supabaseSecrets.keys()) {
      // eslint-disable-next-line no-continue
      if (!matchesSchema(key, environment?.slug || "", keySchema) || SUPABASE_INTERNAL_SECRETS.includes(key)) continue;

      if (!secretMap[key]) {
        toDelete.push(key);
      }
    }

    for await (const batch of chunkArray(toDelete, 100)) {
      try {
        await new SupabaseClient(secretSync.connection).deleteVariables(config.projectId, ...batch);
      } catch (error) {
        throw new SecretSyncError({
          error,
          secretKey: batch[0] // Use the first key in the batch for error reporting
        });
      }
    }
  },

  async removeSecrets(secretSync: TSupabaseSyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const config = secretSync.destinationConfig;

    const variables = await new SupabaseClient(secretSync.connection).getVariables(config.projectId);

    const supabaseSecrets = new Map(variables!.map((variable) => [variable.name, variable]));

    const toDelete: string[] = [];

    for (const key of supabaseSecrets.keys()) {
      if (SUPABASE_INTERNAL_SECRETS.includes(key) || !(key in secretMap)) continue;

      toDelete.push(key);
    }

    for await (const batch of chunkArray(toDelete, 100)) {
      try {
        await new SupabaseClient(secretSync.connection).deleteVariables(config.projectId, ...batch);
      } catch (error) {
        throw new SecretSyncError({
          error,
          secretKey: batch[0] // Use the first key in the batch for error reporting
        });
      }
    }
  }
};
