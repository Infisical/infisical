import { request } from "@app/lib/config/request";
import { FLOO_API_URL } from "@app/services/app-connection/floo/floo-connection-fns";
import {
  TDeleteFlooVariable,
  TFlooListVariables,
  TFlooSyncWithCredentials,
  TPutFlooVariable
} from "@app/services/secret-sync/floo/floo-sync-types";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

// NOTE: the Floo env-var endpoints below follow the Floo API shape used by
// the Floo MCP server (Bearer Floo API key, app-scoped env vars). They need
// verification against a live Floo API key before this sync is enabled in
// production; see the PR description.
const flooHeaders = (apiKey: string) => ({
  Authorization: `Bearer ${apiKey}`,
  "Content-Type": "application/json",
  Accept: "application/json"
});

const listFlooSecrets = async ({ apiKey, appId }: TFlooListVariables) => {
  const { data } = await request.get<{ variables?: Record<string, string> }>(
    `${FLOO_API_URL}/apps/${appId}/env`,
    { headers: flooHeaders(apiKey) }
  );

  return data.variables ?? {};
};

const putFlooSecrets = async ({ apiKey, appId, secretMap }: TPutFlooVariable) => {
  const variables = Object.fromEntries(Object.entries(secretMap).map(([key, { value }]) => [key, value]));

  await request.put(`${FLOO_API_URL}/apps/${appId}/env`, { variables }, { headers: flooHeaders(apiKey) });
};

const deleteFlooSecrets = async ({ apiKey, appId, keys }: TDeleteFlooVariable) => {
  if (keys.length === 0) return;

  await request.delete(`${FLOO_API_URL}/apps/${appId}/env`, {
    headers: flooHeaders(apiKey),
    data: { keys }
  });
};

export const FlooSyncFns = {
  syncSecrets: async (secretSync: TFlooSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    const {
      connection,
      environment,
      destinationConfig: { appId }
    } = secretSync;

    const { apiKey } = connection.credentials;

    try {
      await putFlooSecrets({ apiKey, appId, secretMap });
    } catch (error) {
      throw new SecretSyncError({
        error
      });
    }

    if (!secretSync.syncOptions.disableSecretDeletion) {
      const secrets = await listFlooSecrets({ apiKey, appId });

      const keys = Object.keys(secrets).filter(
        (secret) =>
          matchesSchema(secret, environment?.slug || "", secretSync.syncOptions.keySchema) && !(secret in secretMap)
      );

      try {
        await deleteFlooSecrets({ apiKey, appId, keys });
      } catch (error) {
        throw new SecretSyncError({
          error
        });
      }
    }
  },
  removeSecrets: async (secretSync: TFlooSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    const {
      connection,
      destinationConfig: { appId }
    } = secretSync;

    const { apiKey } = connection.credentials;

    const secrets = await listFlooSecrets({ apiKey, appId });

    const keys = Object.keys(secrets).filter((secret) => secret in secretMap);

    try {
      await deleteFlooSecrets({ apiKey, appId, keys });
    } catch (error) {
      throw new SecretSyncError({
        error
      });
    }
  },
  getSecrets: async (secretSync: TFlooSyncWithCredentials) => {
    const {
      connection,
      destinationConfig: { appId }
    } = secretSync;

    const { apiKey } = connection.credentials;

    const secrets = await listFlooSecrets({ apiKey, appId });

    const secretMap: TSecretMap = Object.fromEntries(
      Object.entries(secrets).map(([key, value]) => [key, { value }])
    );

    return secretMap;
  }
};
