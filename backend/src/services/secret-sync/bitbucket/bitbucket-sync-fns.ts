import { bitbucketAuthHeader } from "@app/domains/platform/app-connections/ce/module";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import {
  TBitbucketListVariables,
  TBitbucketListVariablesResponse,
  TBitbucketSyncWithCredentials,
  TBitbucketVariable,
  TDeleteBitbucketVariable,
  TPutBitbucketVariable
} from "@app/services/secret-sync/bitbucket/bitbucket-sync-types";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";

const BITBUCKET_VARIABLES_PAGE_SIZE = 100;
const BITBUCKET_VARIABLES_MAX_PAGES = 50;
const BITBUCKET_API_ORIGIN = new URL(IntegrationUrls.BITBUCKET_API_URL).origin;

const buildVariablesUrl = (workspace: string, repository: string, environment?: string, uuid?: string): string => {
  const baseUrl = `${IntegrationUrls.BITBUCKET_API_URL}/2.0/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repository)}`;

  if (environment) {
    return `${baseUrl}/deployments_config/environments/${environment}/variables/${uuid || ""}`;
  }

  return `${baseUrl}/pipelines_config/variables/${uuid || ""}`;
};

const listVariables = async ({
  workspaceSlug,
  repositorySlug,
  environmentId,
  authHeader
}: TBitbucketListVariables): Promise<TBitbucketVariable[]> => {
  const variables: TBitbucketVariable[] = [];
  const kind = environmentId ? "deployment" : "pipeline";
  const repository = `'${workspaceSlug}/${repositorySlug}'`;
  const requested = new Set<string>();
  let url = `${buildVariablesUrl(workspaceSlug, repositorySlug, environmentId)}?pagelen=${BITBUCKET_VARIABLES_PAGE_SIZE}`;

  for (let page = 0; page < BITBUCKET_VARIABLES_MAX_PAGES; page += 1) {
    requested.add(new URL(url).href);
    // eslint-disable-next-line no-await-in-loop
    const { data } = await request.get<TBitbucketListVariablesResponse>(url, {
      headers: {
        Authorization: authHeader,
        Accept: "application/json"
      }
    });

    variables.push(...data.values);

    if (!data.next || data.values.length === 0) return variables;

    // Every page request carries the connection's API token, and Bitbucket has sent next links on hosts other than
    // its API, so a link that leaves the API origin is never followed. A link back to a page already read would
    // never end.
    const nextUrl = new URL(data.next);
    const isOtherHost = nextUrl.origin !== BITBUCKET_API_ORIGIN;
    if (isOtherHost || requested.has(nextUrl.href)) {
      logger.warn(
        `Bitbucket sync refused a next-page link [reason=${isOtherHost ? "other-host" : "repeated-page"}] [host=${nextUrl.host}] [workspace=${workspaceSlug}] [repository=${repositorySlug}] [environmentId=${environmentId ?? ""}] [pagesRead=${page + 1}]`
      );
      throw new Error(
        `Could not read the Bitbucket ${kind} variables of repository ${repository}: Bitbucket returned an invalid link to the next page. Sync again later, and contact Infisical support if it keeps failing.`
      );
    }
    url = data.next;
  }

  // Returning a partial list would make variables past the cap look absent: the sync would try to
  // create them (Bitbucket answers 409) and skip deleting the ones it owns.
  throw new Error(
    `Could not sync repository ${repository}: it has more than ${(BITBUCKET_VARIABLES_PAGE_SIZE * BITBUCKET_VARIABLES_MAX_PAGES).toLocaleString("en-US")} Bitbucket ${kind} variables, the most Infisical reads. Remove unused variables and sync again.`
  );
};

const upsertVariable = async ({
  workspaceSlug,
  repositorySlug,
  environmentId,
  key,
  value,
  existingVariables,
  authHeader
}: {
  workspaceSlug: string;
  repositorySlug: string;
  environmentId?: string;
  key: string;
  value: string;
  existingVariables: TBitbucketVariable[];
  authHeader: string;
}) => {
  const existingVariable = existingVariables.find((variable) => variable.key === key);
  const requestData = { key, value, secured: true };
  const headers = {
    Authorization: authHeader,
    "Content-Type": "application/json"
  };

  if (existingVariable) {
    const url = buildVariablesUrl(workspaceSlug, repositorySlug, environmentId, existingVariable.uuid);
    return request.put(url, requestData, { headers });
  }

  const url = buildVariablesUrl(workspaceSlug, repositorySlug, environmentId);
  return request.post(url, requestData, { headers });
};

const putVariables = async ({
  workspaceSlug,
  repositorySlug,
  environmentId,
  secretMap,
  authHeader
}: TPutBitbucketVariable & { secretMap: TSecretMap; authHeader: string }) => {
  const existingVariables = await listVariables({
    workspaceSlug,
    repositorySlug,
    environmentId,
    authHeader
  });

  const promises = Object.entries(secretMap).map(([key, { value }]) =>
    upsertVariable({
      workspaceSlug,
      repositorySlug,
      environmentId,
      key,
      value,
      existingVariables,
      authHeader
    })
  );

  return Promise.all(promises);
};

const deleteVariables = async ({
  workspaceSlug,
  repositorySlug,
  environmentId,
  keys,
  authHeader
}: TDeleteBitbucketVariable) => {
  const existingVariables = await listVariables({
    workspaceSlug,
    repositorySlug,
    environmentId,
    authHeader
  });

  const variablesToDelete = existingVariables.filter((variable) => keys.includes(variable.key));
  const promises = variablesToDelete.map((variable) => {
    const url = buildVariablesUrl(workspaceSlug, repositorySlug, environmentId, variable.uuid);
    return request.delete(url, {
      headers: { Authorization: authHeader }
    });
  });

  return Promise.all(promises);
};

export const BitbucketSyncFns = {
  syncSecrets: async (secretSync: TBitbucketSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    const {
      connection,
      environment,
      destinationConfig: { workspaceSlug, repositorySlug, environmentId }
    } = secretSync;

    const { email, apiToken } = connection.credentials;
    const authHeader = bitbucketAuthHeader(email, apiToken);

    try {
      await putVariables({
        workspaceSlug,
        repositorySlug,
        environmentId,
        secretMap,
        authHeader
      });
    } catch (error) {
      throw new SecretSyncError({ error });
    }

    if (secretSync.syncOptions.disableSecretDeletion) return;

    try {
      const existingVariables = await listVariables({
        workspaceSlug,
        repositorySlug,
        environmentId,
        authHeader
      });

      const keysToDelete = existingVariables
        .map((variable) => variable.key)
        .filter(
          (secret) =>
            matchesSchema(secret, environment?.slug || "", secretSync.syncOptions.keySchema) && !(secret in secretMap)
        );

      if (keysToDelete.length > 0) {
        await deleteVariables({
          workspaceSlug,
          repositorySlug,
          environmentId,
          keys: keysToDelete,
          authHeader
        });
      }
    } catch (error) {
      throw new SecretSyncError({ error });
    }
  },

  removeSecrets: async (secretSync: TBitbucketSyncWithCredentials, payload: TSecretSyncPayload) => {
    const secretMap = payload.flatten();
    const {
      connection,
      destinationConfig: { workspaceSlug, repositorySlug, environmentId }
    } = secretSync;

    const { email, apiToken } = connection.credentials;
    const authHeader = bitbucketAuthHeader(email, apiToken);

    try {
      const existingVariables = await listVariables({
        workspaceSlug,
        repositorySlug,
        environmentId,
        authHeader
      });

      const keysToRemove = existingVariables.map((variable) => variable.key).filter((secret) => secret in secretMap);

      if (keysToRemove.length > 0) {
        await deleteVariables({
          workspaceSlug,
          repositorySlug,
          environmentId,
          keys: keysToRemove,
          authHeader
        });
      }
    } catch (error) {
      throw new SecretSyncError({ error });
    }
  },

  getSecrets: async (secretSync: TBitbucketSyncWithCredentials): Promise<TSecretMap> => {
    throw new Error(`${SECRET_SYNC_NAME_MAP[secretSync.destination]} does not support importing secrets.`);
  }
};
