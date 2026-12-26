/* eslint-disable no-continue */
import { HttpStatusCode, isAxiosError } from "axios";

import {
  NetlifyClient,
  TNetlifyConnectionConfig,
  TNetlifyVariableValue
} from "@app/domains/platform/app-connections/ce/module";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { SecretSyncError } from "../secret-sync-errors";
import type { TNetlifySyncWithCredentials } from "./netlify-sync-types";

const throwNetlifySyncError = (error: unknown, secretKey?: string): never => {
  throw new SecretSyncError({
    error,
    secretKey,
    // Netlify answers 400 for variables it refuses to store, so retrying the same request can't succeed.
    shouldRetry: !(isAxiosError(error) && error.response?.status === HttpStatusCode.BadRequest)
  });
};

const getNetlifyVariables = async (
  connection: TNetlifyConnectionConfig,
  ...args: Parameters<NetlifyClient["getVariables"]>
) => {
  try {
    return await new NetlifyClient(connection).getVariables(...args);
  } catch (error) {
    throwNetlifySyncError(error);
  }
};

const pickValueForContext = (
  values: TNetlifyVariableValue[],
  context: string | undefined
): TNetlifyVariableValue | undefined => {
  const contextValue = context ? values.find((value) => value.context === context) : undefined;

  return contextValue ?? values.find((value) => value.context === "all");
};

export const NetlifySyncFns = {
  async getSecrets(secretSync: TNetlifySyncWithCredentials): Promise<TSecretMap> {
    const config = secretSync.destinationConfig;

    const params = {
      account_id: config.accountId,
      context_name: config.context, // Only used in the case of getVariables
      site_id: config.siteId
    };

    const variables = await getNetlifyVariables(secretSync.connection, params);

    const map = {} as TSecretMap;

    for (const variable of variables ?? []) {
      if (variable.is_secret) continue;

      const value = pickValueForContext(variable.values, config.context);
      if (!value) continue;

      map[variable.key] = {
        value: value.value ?? ""
      };
    }

    return map;
  },

  async syncSecrets(secretSync: TNetlifySyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const {
      environment,
      syncOptions: { disableSecretDeletion, keySchema }
    } = secretSync;

    const config = secretSync.destinationConfig;

    const baseParams = {
      account_id: config.accountId,
      site_id: config.siteId
    };

    const params = {
      ...baseParams,
      context_name: config.context
    };

    const variables = await getNetlifyVariables(secretSync.connection, baseParams);
    const existingInNetlify = Object.fromEntries(variables?.map((variable) => [variable.key, variable]) ?? []);

    const variablesToCreate = Object.keys(secretMap).filter((key) => !existingInNetlify[key]);
    const variablesToUpdate = Object.keys(secretMap).filter((key) => existingInNetlify[key]);
    const variablesToDelete = disableSecretDeletion
      ? []
      : // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
        Object.keys(existingInNetlify).filter(
          (key) =>
            !secretMap[key] &&
            matchesSchema(key, environment?.slug || "", keySchema) &&
            existingInNetlify[key].values.some((v) => v.context === config.context)
        );

    for await (const key of variablesToCreate) {
      try {
        await new NetlifyClient(secretSync.connection).createVariable(params, {
          key,
          is_secret: false,
          values: [{ context: config.context, value: secretMap[key].value }]
        });
      } catch (error) {
        throwNetlifySyncError(error, key);
      }
    }

    for await (const key of variablesToUpdate) {
      try {
        await new NetlifyClient(secretSync.connection).updateVariableValue(params, {
          key,
          context: config.context,
          value: secretMap[key].value
        });
      } catch (error) {
        throwNetlifySyncError(error, key);
      }
    }

    for await (const key of variablesToDelete) {
      try {
        const variable = existingInNetlify[key];
        const remainingValues = variable.values.filter((v) => v.context !== config.context);
        const variableToDelete = variable.values.filter((v) => v.context === config.context);

        if (variableToDelete.length > 0 && variableToDelete[0].id) {
          await new NetlifyClient(secretSync.connection).deleteVariableValue(params, {
            key,
            id: variableToDelete[0].id
          });
        }

        // Delete variable if it doesn't have any values left.
        if (remainingValues.length === 0) {
          await new NetlifyClient(secretSync.connection).deleteVariable(params, { key });
        }
      } catch (error) {
        throwNetlifySyncError(error, key);
      }
    }
  },

  async removeSecrets(secretSync: TNetlifySyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const config = secretSync.destinationConfig;

    const baseParams = {
      account_id: config.accountId,
      site_id: config.siteId
    };

    const params = {
      ...baseParams,
      context_name: config.context
    };

    const variables = await getNetlifyVariables(secretSync.connection, baseParams);

    const existingSecrets = Object.fromEntries(variables?.map((variable) => [variable.key, variable]) ?? []);

    for await (const secret of Object.keys(existingSecrets)) {
      try {
        if (secret in secretMap) {
          const variable = existingSecrets[secret];
          const remainingValues = variable.values.filter((v) => v.context !== config.context);
          const variableToDelete = variable.values.filter((v) => v.context === config.context);

          if (variableToDelete.length > 0 && variableToDelete[0].id) {
            await new NetlifyClient(secretSync.connection).deleteVariableValue(params, {
              key: secret,
              id: variableToDelete[0].id
            });
          }

          // Delete variable if it doesn't have any values left.
          if (remainingValues.length === 0) {
            await new NetlifyClient(secretSync.connection).deleteVariable(params, { key: secret });
          }
        }
      } catch (error) {
        throw new SecretSyncError({
          error,
          secretKey: secret
        });
      }
    }
  }
};
