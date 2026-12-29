import { beforeEach, describe, expect, it, vi } from "vitest";

import { CHECKLY_VARIABLES_MAX_PAGES } from "@app/domains/platform/app-connections/ce/module";

import { SecretSyncError } from "../secret-sync-errors";
import { createSecretSyncPayload } from "../secret-sync-payload";
import { ChecklySyncFns } from "./checkly-sync-fns";
import { TChecklySyncWithCredentials } from "./checkly-sync-types";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));
vi.mock("@app/lib/config/request", () => ({ createRequestClient: () => ({ request: requestMock }) }));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/services/secret-sync/secret-sync-fns", () => ({
  matchesSchema: (key: string, _environment: string, schema?: string) =>
    !schema || key.startsWith(schema.replace("{{secretKey}}", ""))
}));

type TRequest = {
  method: string;
  url: string;
  params?: { limit: number; page: number };
  data?: Record<string, unknown>;
};
type TGroup = { name: string; environmentVariables: { key: string; value: string; locked: boolean }[] };

const notFound = () => Object.assign(new Error("Not found"), { isAxiosError: true, response: { status: 404 } });

const fakeChecklyAccount = (
  initialKeys: string[] = [],
  initialGroup: TGroup = { name: "group", environmentVariables: [] }
) => {
  let group = initialGroup;
  const variables = new Map(initialKeys.map((key) => [key, `old-${key}`]));

  requestMock.mockImplementation(async ({ method, url, params, data }: TRequest) => {
    const key = url.startsWith("/v1/variables/") ? decodeURIComponent(url.slice("/v1/variables/".length)) : undefined;
    const respond = (body: unknown) => ({ status: 200, headers: {}, data: body });

    if (url === "/v1/variables" && method === "GET") {
      const all = [...variables].map(([name, value]) => ({ key: name, value, locked: true, secret: true }));
      const { limit, page } = params!;
      return respond(all.slice((page - 1) * limit, page * limit));
    }
    if (url === "/v1/variables" && method === "POST") {
      variables.set(data!.key as string, data!.value as string);
      return respond(data);
    }
    if (key !== undefined && method === "GET") {
      if (!variables.has(key)) throw notFound();
      return respond({ key, value: variables.get(key) });
    }
    if (key !== undefined && method === "PUT") {
      variables.set(key, data!.value as string);
      return respond(data);
    }
    if (key !== undefined && method === "DELETE") {
      if (!variables.has(key)) throw notFound();
      variables.delete(key);
      return respond({});
    }
    if (url.startsWith("/v1/check-groups/") && method === "GET") {
      return respond({ id: 1, ...group });
    }
    if (url.startsWith("/v2/check-groups/") && method === "PUT") {
      group = { ...group, environmentVariables: data!.environmentVariables as TGroup["environmentVariables"] };
      return respond({});
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  });

  return { keys: () => [...variables.keys()].sort(), group: () => group };
};

const keysOf = (count: number) =>
  Array.from({ length: count }, (_, index) => `SECRET_${String(index + 1).padStart(3, "0")}`);

const payloadOf = (secrets: Record<string, string>) =>
  createSecretSyncPayload(
    Object.entries(secrets).map(([key, value]) => ({ key, path: "/", value })),
    { environment: "prod" }
  );

const valuesOf = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, `value-${key}`]));

const syncWith = (syncOptions: Record<string, unknown> = {}, destinationConfig: Record<string, unknown> = {}) =>
  ({
    destination: "checkly",
    connection: { method: "api-key", credentials: { apiKey: "token" }, orgId: "org" },
    destinationConfig: { accountId: "account", ...destinationConfig },
    environment: { slug: "prod" },
    syncOptions: { disableSecretDeletion: false, ...syncOptions }
  }) as unknown as TChecklySyncWithCredentials;

describe("ChecklySyncFns global variables", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it.each([50, 51, 120])("deletes every stale variable when Checkly holds %i variables", async (total) => {
    const existing = keysOf(total);
    const kept = existing.slice(0, 10);
    const account = fakeChecklyAccount(existing);

    await ChecklySyncFns.syncSecrets(syncWith(), payloadOf(valuesOf(kept)));

    expect(account.keys()).toEqual(kept);
  });

  it.each([50, 51, 120])("removes every synced variable when Checkly holds %i variables", async (total) => {
    const existing = keysOf(total);
    const account = fakeChecklyAccount([...existing, "UNRELATED"]);

    await ChecklySyncFns.removeSecrets(syncWith(), payloadOf(valuesOf(existing)));

    expect(account.keys()).toEqual(["UNRELATED"]);
  });

  it("clears the variables past the first page after 6 of 60 secrets are deleted", async () => {
    const account = fakeChecklyAccount(keysOf(60));

    await ChecklySyncFns.syncSecrets(syncWith(), payloadOf(valuesOf(keysOf(54))));
    expect(account.keys()).toEqual(keysOf(54));

    await ChecklySyncFns.removeSecrets(syncWith(), payloadOf(valuesOf(keysOf(54))));
    expect(account.keys()).toEqual([]);
  });

  it("creates new variables and updates existing ones", async () => {
    const account = fakeChecklyAccount(["EXISTING"]);

    await ChecklySyncFns.syncSecrets(syncWith(), payloadOf({ EXISTING: "new", ADDED: "added" }));

    expect(account.keys()).toEqual(["ADDED", "EXISTING"]);
    const writes = (requestMock.mock.calls as [TRequest][]).map(([config]) => `${config.method} ${config.url}`);
    expect(writes).toContain("PUT /v1/variables/EXISTING");
    expect(writes).toContain("POST /v1/variables");
  });

  it("keeps stale variables when secret deletion is disabled", async () => {
    const account = fakeChecklyAccount(keysOf(60));

    await ChecklySyncFns.syncSecrets(syncWith({ disableSecretDeletion: true }), payloadOf({ SECRET_001: "v" }));

    expect(account.keys()).toEqual(keysOf(60));
  });

  it("only deletes variables the key schema owns", async () => {
    const account = fakeChecklyAccount(["INF_STALE", "MANUAL"]);

    await ChecklySyncFns.syncSecrets(syncWith({ keySchema: "INF_{{secretKey}}" }), payloadOf({ INF_KEEP: "v" }));

    expect(account.keys()).toEqual(["INF_KEEP", "MANUAL"]);
  });

  it("skips empty values and deletes the variable they replace", async () => {
    const account = fakeChecklyAccount(["EMPTY"]);

    await ChecklySyncFns.syncSecrets(syncWith(), payloadOf({ EMPTY: " ", SET: "v" }));

    expect(account.keys()).toEqual(["SET"]);
  });

  it("does not treat inherited object properties as synced secrets", async () => {
    const account = fakeChecklyAccount(["constructor", "toString"]);

    await ChecklySyncFns.removeSecrets(syncWith(), payloadOf({}));

    expect(account.keys()).toEqual(["constructor", "toString"]);
  });

  it("refuses to sync from an incomplete view when Checkly has more variables than the page cap", async () => {
    fakeChecklyAccount(keysOf((CHECKLY_VARIABLES_MAX_PAGES + 1) * 50));

    const sync = ChecklySyncFns.syncSecrets(syncWith(), payloadOf({ SECRET_001: "v" }));

    await expect(sync).rejects.toBeInstanceOf(SecretSyncError);
    await expect(sync).rejects.toMatchObject({ shouldRetry: false });
  });
});

describe("ChecklySyncFns check group", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  const existingVariables = [
    { key: "KEEP", value: "old", locked: true },
    { key: "STALE", value: "old", locked: true }
  ];

  it("replaces the group's variables with the synced ones", async () => {
    const account = fakeChecklyAccount([], { name: "group", environmentVariables: [...existingVariables] });

    await ChecklySyncFns.syncSecrets(syncWith({}, { groupId: "1" }), payloadOf({ KEEP: "new", ADDED: "a" }));

    expect(account.group().environmentVariables.map(({ key, value }) => [key, value])).toEqual([
      ["KEEP", "new"],
      ["ADDED", "a"]
    ]);
  });

  it("removes only the synced variables from the group", async () => {
    const account = fakeChecklyAccount([], { name: "group", environmentVariables: [...existingVariables] });

    await ChecklySyncFns.removeSecrets(syncWith({}, { groupId: "1" }), payloadOf({ STALE: "x" }));

    expect(account.group().environmentVariables.map(({ key }) => key)).toEqual(["KEEP"]);
  });
});
