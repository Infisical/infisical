import { AxiosResponse } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { OctopusDeployClient } from "@app/domains/platform/app-connections/ce/module";
import { safeRequest } from "@app/lib/validator";

import { TSecretSyncPayload } from "../secret-sync-payload";
import { OctopusDeploySyncFns } from "./octopus-deploy-sync-fns";
import {
  TOctopusDeploySyncWithCredentials,
  TOctopusDeployVariable,
  TOctopusDeployVariableSet
} from "./octopus-deploy-sync-types";

type TScope = TOctopusDeployVariable["Scope"];
type TScopeValues = TOctopusDeploySyncWithCredentials["destinationConfig"]["scopeValues"];

const DEVELOPMENT = "Environments-1";
const PRODUCTION = "Environments-2";

let variables: TOctopusDeployVariable[] = [];
let nextId = 1;

// Octopus never returns a sensitive value, and keeps the stored one when a variable comes back without it.
const saveVariables = (incoming: TOctopusDeployVariable[]) => {
  const stored = new Map(variables.map((variable) => [variable.Id, variable]));
  variables = incoming.map((variable) => {
    const saved = {
      ...variable,
      Id: variable.Id ?? `variable-${nextId}`,
      Value: variable.Value ?? stored.get(variable.Id)?.Value
    };
    nextId += 1;
    return saved;
  });
};

const seedVariable = (name: string, value: string, scope: TScope, isSensitive = true) => {
  const variable: TOctopusDeployVariable = {
    Name: name,
    Value: value,
    Description: "",
    Scope: scope,
    IsEditable: false,
    Prompt: null,
    Type: isSensitive ? "Sensitive" : "String",
    IsSensitive: isSensitive
  };
  saveVariables([...variables, variable]);
};

const storedVariables = () =>
  variables
    .map(({ Name, Value, Scope }) => {
      const scope = Object.entries(Scope)
        .filter(([, values]) => values?.length)
        .map(([type, values]) => `${type}:${values.join(",")}`)
        .join(";");
      return `${scope || "unscoped"}/${Name}=${Value}`;
    })
    .sort();

const syncWith = (scopeValues: TScopeValues, syncOptions: Record<string, unknown> = {}) =>
  ({
    connection: { credentials: { instanceUrl: "https://octopus.example.com", apiKey: "API-KEY" } },
    environment: { slug: "dev" },
    syncOptions,
    destinationConfig: { spaceId: "Spaces-1", projectId: "Projects-1", scope: "project", scopeValues }
  }) as unknown as TOctopusDeploySyncWithCredentials;

const payloadOf = (secrets: Record<string, string>) =>
  ({
    flatten: () => Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, { value }]))
  }) as unknown as TSecretSyncPayload;

describe("OctopusDeploySyncFns", () => {
  beforeEach(() => {
    variables = [];
    nextId = 1;

    vi.spyOn(OctopusDeployClient.prototype, "resolveInstanceUrl").mockResolvedValue("https://octopus.example.com");
    vi.spyOn(safeRequest, "get").mockImplementation(
      async () =>
        ({
          data: {
            Variables: variables.map((variable) => (variable.IsSensitive ? { ...variable, Value: null } : variable))
          }
        }) as AxiosResponse
    );
    vi.spyOn(safeRequest, "put").mockImplementation(async (_url, body) => {
      saveVariables((body as TOctopusDeployVariableSet).Variables);
      return { data: {} } as AxiosResponse;
    });
  });

  test.each([false, true])(
    "keeps the variables of a sync with another scope when disableSecretDeletion is %s",
    async (disableSecretDeletion) => {
      const production = syncWith({ environments: [PRODUCTION] }, { disableSecretDeletion });
      const development = syncWith({ environments: [DEVELOPMENT] }, { disableSecretDeletion });

      await OctopusDeploySyncFns.syncSecrets(production, payloadOf({ DB: "prod", ONLY_PROD: "1" }));
      await OctopusDeploySyncFns.syncSecrets(development, payloadOf({ DB: "dev" }));

      expect(storedVariables()).toEqual([
        `Environment:${DEVELOPMENT}/DB=dev`,
        `Environment:${PRODUCTION}/DB=prod`,
        `Environment:${PRODUCTION}/ONLY_PROD=1`
      ]);
    }
  );

  test.each<[string, TScopeValues, TScope, string]>([
    ["a scope", { environments: [PRODUCTION] }, { Environment: [PRODUCTION] }, `Environment:${PRODUCTION}`],
    ["no scope", undefined, {}, "unscoped"],
    ["empty scope values", { environments: [], roles: [] }, {}, "unscoped"]
  ])("updates and deletes its own variables with %s", async (_, scopeValues, scope, label) => {
    seedVariable("DB", "old", scope);
    seedVariable("STALE", "old", scope);
    seedVariable("PLAIN", "text", scope, false);
    seedVariable("DB", "other", { Environment: [DEVELOPMENT] });
    seedVariable("DB", "tenant", { ...scope, TenantTag: ["Region/EU"] });

    await OctopusDeploySyncFns.syncSecrets(syncWith(scopeValues), payloadOf({ DB: "new" }));

    const labelWithTenant = label === "unscoped" ? "TenantTag:Region/EU" : `${label};TenantTag:Region/EU`;
    expect(storedVariables()).toEqual(
      [
        `${label}/DB=new`,
        `${label}/PLAIN=text`,
        `Environment:${DEVELOPMENT}/DB=other`,
        `${labelWithTenant}/DB=tenant`
      ].sort()
    );
  });

  test("keeps stale variables of its own scope when secret deletion is disabled", async () => {
    seedVariable("DB", "old", { Environment: [PRODUCTION] });
    seedVariable("STALE", "old", { Environment: [PRODUCTION] });

    await OctopusDeploySyncFns.syncSecrets(
      syncWith({ environments: [PRODUCTION] }, { disableSecretDeletion: true }),
      payloadOf({ DB: "new" })
    );

    expect(storedVariables()).toEqual([`Environment:${PRODUCTION}/DB=new`, `Environment:${PRODUCTION}/STALE=old`]);
  });

  test("recognizes its own scope when Octopus returns the values in another order, case or without repeats", async () => {
    seedVariable("DB", "old", { Role: ["web", "Database"], Environment: [PRODUCTION, DEVELOPMENT] });

    await OctopusDeploySyncFns.syncSecrets(
      syncWith({ environments: [DEVELOPMENT, PRODUCTION], roles: ["database", "Web", "web"] }),
      payloadOf({ DB: "new" })
    );

    expect(variables.map(({ Name, Value }) => ({ Name, Value }))).toEqual([{ Name: "DB", Value: "new" }]);
  });

  test("removeSecrets removes only the variables of its own scope", async () => {
    seedVariable("DB", "prod", { Environment: [PRODUCTION] });
    seedVariable("DB", "dev", { Environment: [DEVELOPMENT] });
    seedVariable("DB", "unscoped", {});
    seedVariable("MANUAL", "1", { Environment: [PRODUCTION] });

    await OctopusDeploySyncFns.removeSecrets(syncWith({ environments: [PRODUCTION] }), payloadOf({ DB: "prod" }));

    expect(storedVariables()).toEqual([
      `Environment:${DEVELOPMENT}/DB=dev`,
      `Environment:${PRODUCTION}/MANUAL=1`,
      "unscoped/DB=unscoped"
    ]);
  });
});
