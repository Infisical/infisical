import { OctopusDeployClient } from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { safeRequest } from "@app/lib/validator";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";
import {
  TOctopusDeploySyncWithCredentials,
  TOctopusDeployVariable,
  TOctopusDeployVariableSet
} from "./octopus-deploy-sync-types";

type TOctopusDeployScopeValues = TOctopusDeploySyncWithCredentials["destinationConfig"]["scopeValues"];

const buildVariableScope = (scopeValues: TOctopusDeployScopeValues): TOctopusDeployVariable["Scope"] => ({
  Environment: scopeValues?.environments,
  Role: scopeValues?.roles,
  Machine: scopeValues?.machines,
  ProcessOwner: scopeValues?.processes,
  Action: scopeValues?.actions,
  Channel: scopeValues?.channels
});

// Octopus holds scope values as case-insensitive sets, so order, case and repeats don't make a different scope.
const getScopeKey = (scope?: TOctopusDeployVariable["Scope"]) =>
  JSON.stringify(
    Object.entries(scope ?? {})
      .filter(([, values]) => values?.length)
      .map(([type, values]) => [type, [...new Set(values.map((value) => value.toLowerCase()))].sort()])
      .sort()
  );

export const OctopusDeploySyncFns = {
  getAuthHeader(apiKey: string): Record<string, string> {
    return {
      "X-NuGet-ApiKey": apiKey,
      "X-Octopus-ApiKey": apiKey,
      Accept: "application/json",
      "Content-Type": "application/json"
    };
  },

  buildVariableUrl(instanceUrl: string, spaceId: string, projectId: string, scope: string): string {
    switch (scope) {
      case "project":
        return `${instanceUrl}/api/${spaceId}/projects/${projectId}/variables`;
      default:
        throw new BadRequestError({
          message: `Unsupported Octopus Deploy scope: ${scope}`
        });
    }
  },

  async syncSecrets(secretSync: TOctopusDeploySyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const {
      connection,
      environment,
      syncOptions: { disableSecretDeletion, keySchema }
    } = secretSync;
    const instanceUrl = await new OctopusDeployClient(connection).resolveInstanceUrl();
    const { apiKey } = connection.credentials;

    const { spaceId, projectId, scope } = secretSync.destinationConfig;

    const url = this.buildVariableUrl(instanceUrl, spaceId, projectId, scope);

    const { data: variableSet } = await safeRequest.get<TOctopusDeployVariableSet>(url, {
      headers: this.getAuthHeader(apiKey)
    });

    const variableScope = buildVariableScope(secretSync.destinationConfig.scopeValues);
    const scopeKey = getScopeKey(variableScope);

    const unmanagedVariables: TOctopusDeployVariable[] = [];
    let sensitiveVariables: TOctopusDeployVariable[] = [];

    variableSet.Variables.forEach((variable) => {
      const isSensitive = variable.IsSensitive || variable.Type === "Sensitive";

      if (!isSensitive || getScopeKey(variable.Scope) !== scopeKey) {
        unmanagedVariables.push(variable);
      } else {
        // sensitive variables in this sync's scope, this could contain infisical secrets
        sensitiveVariables.push(variable);
      }
    });

    // Build new variables array from secret map
    const newVariables: TOctopusDeployVariable[] = Object.entries(secretMap).map(([key, secret]) => ({
      Name: key,
      Value: secret.value,
      Description: secret.comment || "",
      Scope: variableScope,
      IsEditable: false,
      Prompt: null,
      Type: "Sensitive",
      IsSensitive: true
    }));

    const keysToDelete = new Set<string>();

    if (!disableSecretDeletion) {
      sensitiveVariables.forEach((variable) => {
        if (!matchesSchema(variable.Name, environment?.slug || "", keySchema)) return;

        if (!secretMap[variable.Name]) {
          keysToDelete.add(variable.Name);
        }
      });
    }

    sensitiveVariables = sensitiveVariables.filter((variable) => !keysToDelete.has(variable.Name));

    const newVariableKeys = newVariables.map((variable) => variable.Name);
    // Keep sensitive variables that are not in the new variables array, to avoid duplication
    sensitiveVariables = sensitiveVariables.filter((variable) => !newVariableKeys.includes(variable.Name));

    await safeRequest.put(
      url,
      {
        ...variableSet,
        Variables: [...unmanagedVariables, ...sensitiveVariables, ...newVariables]
      },
      {
        headers: this.getAuthHeader(apiKey)
      }
    );
  },
  async removeSecrets(secretSync: TOctopusDeploySyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const {
      connection,
      destinationConfig: { spaceId, projectId, scope, scopeValues }
    } = secretSync;

    const instanceUrl = await new OctopusDeployClient(connection).resolveInstanceUrl();
    const { apiKey } = connection.credentials;

    const url = this.buildVariableUrl(instanceUrl, spaceId, projectId, scope);

    const { data: variableSet } = await safeRequest.get<TOctopusDeployVariableSet>(url, {
      headers: this.getAuthHeader(apiKey)
    });

    const infisicalSecretKeys = Object.keys(secretMap);
    const scopeKey = getScopeKey(buildVariableScope(scopeValues));

    const variablesToDelete = variableSet.Variables.filter(
      (variable) =>
        infisicalSecretKeys.includes(variable.Name) &&
        variable.IsSensitive === true &&
        variable.Type === "Sensitive" &&
        getScopeKey(variable.Scope) === scopeKey
    ).map((variable) => variable.Id);

    await safeRequest.put(
      url,
      {
        ...variableSet,
        Variables: variableSet.Variables.filter((variable) => !variablesToDelete.includes(variable.Id))
      },
      {
        headers: this.getAuthHeader(apiKey)
      }
    );
  },
  async getSecrets(secretSync: TOctopusDeploySyncWithCredentials): Promise<TSecretMap> {
    throw new Error(`${SECRET_SYNC_NAME_MAP[secretSync.destination]} does not support importing secrets.`);
  }
};
