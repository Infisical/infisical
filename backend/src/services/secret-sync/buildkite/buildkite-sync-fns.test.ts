/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

// `vi.mock` factories are hoisted above imports, so the spy they reference must come from `vi.hoisted`.
const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { request: (...args: unknown[]) => (requestMock as any)(...args) },
  isRetryableRequestError: vi.fn(() => false)
}));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
// A key schema of "INF_{{secretKey}}" owns every secret starting with "INF_"; without one, every secret
vi.mock("@app/services/secret-sync/secret-sync-fns", () => ({
  matchesSchema: (key: string, _environment: string, schema?: string) =>
    !schema || key.startsWith(schema.replace("{{secretKey}}", ""))
}));
vi.mock("../secret-sync-maps", () => ({ SECRET_SYNC_NAME_MAP: { buildkite: "Buildkite" } }));

/* eslint-disable import/first */
import { SecretSyncError } from "../secret-sync-errors";
import { BuildkiteSyncFns } from "./buildkite-sync-fns";
/* eslint-enable import/first */

const SECRETS_PATH = "/v2/organizations/acme/clusters/9bf7650d-52ba-40e6-a18e-7a34a109f8bc/secrets";

const syncWith = (syncOptions: Record<string, unknown> = {}, destinationConfig: Record<string, unknown> = {}) =>
  ({
    id: "sync-id",
    destination: "buildkite",
    connection: { credentials: { apiToken: "bkua_token" } },
    destinationConfig: {
      organizationSlug: "acme",
      clusterId: "9bf7650d-52ba-40e6-a18e-7a34a109f8bc",
      clusterName: "Default",
      ...destinationConfig
    },
    environment: { slug: "prod" },
    syncOptions: { disableSecretDeletion: false, ...syncOptions }
  }) as any;

const payloadOf = (secrets: Record<string, string>) =>
  ({
    flatten: () => Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, { value }]))
  }) as any;

const axiosErrorWithStatus = (status: number, data?: unknown) =>
  new AxiosError("Request failed", undefined, undefined, undefined, { status, data, headers: {} } as AxiosResponse);

type TFakeSecret = { key: string; value: string; description?: string; policy?: string };

// Answers like Buildkite does: keys are unique regardless of case, values are never returned, and a blank value is a 500
const fakeBuildkite = (initial: Record<string, string>, details: Record<string, Partial<TFakeSecret>> = {}) => {
  const secrets = new Map<string, TFakeSecret>(
    Object.entries(initial).map(([key, value]) => [`id-${key}`, { key, value, ...details[key] }])
  );

  requestMock.mockImplementation(async ({ method, url, data }: { method: string; url: string; data?: any }) => {
    const id = url.slice(SECRETS_PATH.length + 1).replace(/\/value$/, "");

    if (method === "GET") {
      return {
        data: [...secrets].map(([secretId, { key, description, policy }]) => ({
          id: secretId,
          key,
          description: description ?? null,
          policy: policy ?? null
        })),
        headers: {}
      };
    }
    if (method === "POST") {
      if (!data.value) throw axiosErrorWithStatus(500, { message: "Internal Server Error" });
      if ([...secrets.values()].some(({ key }) => key.toLowerCase() === data.key.toLowerCase())) {
        throw axiosErrorWithStatus(422, { message: "Validation failed: Key already_exists" });
      }
      secrets.set(`id-${data.key}`, {
        key: data.key,
        value: data.value,
        description: data.description,
        policy: data.policy
      });
      return { data: {}, headers: {} };
    }
    if (!secrets.has(id)) throw axiosErrorWithStatus(404, { message: "No secret found" });
    if (method === "PUT" && url.endsWith("/value")) secrets.get(id)!.value = data.value;
    else if (method === "PUT") secrets.get(id)!.policy = data.policy;
    if (method === "DELETE") secrets.delete(id);

    return { data: {}, headers: {} };
  });

  const destination = () => Object.fromEntries([...secrets.values()].map(({ key, value }) => [key, value]));
  destination.secret = (key: string) => [...secrets.values()].find((secret) => secret.key === key);
  return destination;
};

describe("BuildkiteSyncFns.syncSecrets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates new secrets, updates existing ones and deletes the ones removed from Infisical", async () => {
    const destination = fakeBuildkite({ API_KEY: "old", STALE: "x" });

    await BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "new", DB_URL: "postgres://" }));

    expect(destination()).toEqual({ API_KEY: "new", DB_URL: "postgres://" });
    expect(requestMock.mock.calls.map(([options]) => `${options.method} ${options.url}`)).toContain(
      `PUT ${SECRETS_PATH}/id-API_KEY/value`
    );
  });

  it("keeps secrets the key schema doesn't own, and every secret when deletion is disabled", async () => {
    const destination = fakeBuildkite({ INF_OLD: "x", OTHER: "y" });

    await BuildkiteSyncFns.syncSecrets(syncWith({ keySchema: "INF_{{secretKey}}" }), payloadOf({ INF_A: "a" }));
    expect(destination()).toEqual({ INF_A: "a", OTHER: "y" });

    await BuildkiteSyncFns.syncSecrets(syncWith({ disableSecretDeletion: true }), payloadOf({ NEW: "n" }));
    expect(destination()).toEqual({ INF_A: "a", OTHER: "y", NEW: "n" });
  });

  it("skips secrets with no value, which Buildkite refuses", async () => {
    const destination = fakeBuildkite({});

    await BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ EMPTY: "", SET: "v" }));

    expect(destination()).toEqual({ SET: "v" });
  });

  it("replaces a secret renamed only in case, which Buildkite treats as the same key", async () => {
    const destination = fakeBuildkite({ api_key: "old" });

    await BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "new" }));

    expect(destination()).toEqual({ API_KEY: "new" });
  });

  it("refuses to replace a secret with an access policy renamed only in case, writing nothing", async () => {
    const policy = "- pipeline_slug: deploy\n  build_branch: main";
    const destination = fakeBuildkite({ api_key: "old", OTHER: "o" }, { api_key: { policy } });

    const sync = BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "new", NEW: "n" }));

    await expect(sync).rejects.toThrow(
      "Infisical won't replace one with an access policy: 'API_KEY' (Buildkite has 'api_key')"
    );
    await expect(sync).rejects.toMatchObject({ secretKey: "API_KEY", shouldRetry: false });
    expect(destination()).toEqual({ api_key: "old", OTHER: "o" });
    expect(destination.secret("api_key")?.policy).toBe(policy);
  });

  it("refuses a case-only rename of a secret with an access policy even when the new value is empty", async () => {
    const policy = "- pipeline_slug: deploy";
    const destination = fakeBuildkite({ api_key: "old" }, { api_key: { policy } });

    await expect(BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "" }))).rejects.toThrow(
      "Infisical won't replace one with an access policy"
    );
    expect(destination.secret("api_key")?.policy).toBe(policy);
  });

  it("deletes a secret renamed only in case to an empty value, which Buildkite can't hold", async () => {
    const destination = fakeBuildkite({ api_key: "old" });

    await BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "" }));

    expect(destination()).toEqual({});
  });

  it("refuses to write when a key differs only in case from a secret the sync doesn't own", async () => {
    const destination = fakeBuildkite({ api_key: "theirs" });

    await expect(
      BuildkiteSyncFns.syncSecrets(syncWith({ disableSecretDeletion: true }), payloadOf({ API_KEY: "ours", B: "b" }))
    ).rejects.toThrow(
      "this sync can't delete, because the key doesn't match the sync's key schema or secret deletion is turned off: 'API_KEY' (Buildkite has 'api_key')"
    );
    expect(destination()).toEqual({ api_key: "theirs" });
  });

  describe("with pipelines selected", () => {
    const pipelines = [
      { id: "pipeline-b", name: "Deploy" },
      { id: "pipeline-a", name: "Build" }
    ];
    const policy = '- pipeline_id: "pipeline-a"\n- pipeline_id: "pipeline-b"';
    const calls = () => requestMock.mock.calls.map(([options]) => `${options.method} ${options.url}`);

    it("gives new and existing secrets a policy for those pipelines, before writing the new value", async () => {
      const destination = fakeBuildkite({ API_KEY: "old" }, { API_KEY: { policy: "- pipeline_slug: other" } });

      await BuildkiteSyncFns.syncSecrets(syncWith({}, { pipelines }), payloadOf({ API_KEY: "new", DB_URL: "db" }));

      expect(destination()).toEqual({ API_KEY: "new", DB_URL: "db" });
      expect(destination.secret("API_KEY")?.policy).toBe(policy);
      expect(destination.secret("DB_URL")?.policy).toBe(policy);
      expect(calls().indexOf(`PUT ${SECRETS_PATH}/id-API_KEY`)).toBeLessThan(
        calls().indexOf(`PUT ${SECRETS_PATH}/id-API_KEY/value`)
      );
    });

    it("restricts an existing secret even when its new value is empty, because Buildkite keeps the old value", async () => {
      const destination = fakeBuildkite({ API_KEY: "old" });

      await BuildkiteSyncFns.syncSecrets(syncWith({}, { pipelines }), payloadOf({ API_KEY: "" }));

      expect(destination()).toEqual({ API_KEY: "old" });
      expect(destination.secret("API_KEY")?.policy).toBe(policy);
    });

    it("doesn't rewrite a policy that already allows exactly those pipelines", async () => {
      fakeBuildkite({ API_KEY: "old" }, { API_KEY: { policy } });

      await BuildkiteSyncFns.syncSecrets(syncWith({}, { pipelines }), payloadOf({ API_KEY: "new" }));

      expect(calls()).not.toContain(`PUT ${SECRETS_PATH}/id-API_KEY`);
    });

    it("replaces a secret with a policy renamed only in case, because the new secret gets the sync's policy", async () => {
      const destination = fakeBuildkite({ api_key: "old" }, { api_key: { policy: "- pipeline_slug: other" } });

      await BuildkiteSyncFns.syncSecrets(syncWith({}, { pipelines }), payloadOf({ API_KEY: "new" }));

      expect(destination()).toEqual({ API_KEY: "new" });
      expect(destination.secret("API_KEY")?.policy).toBe(policy);
    });
  });

  it("leaves access policies alone when no pipelines are selected", async () => {
    const destination = fakeBuildkite({ API_KEY: "old" }, { API_KEY: { policy: "- pipeline_slug: deploy" } });

    await BuildkiteSyncFns.syncSecrets(syncWith({}, { pipelines: [] }), payloadOf({ API_KEY: "new", NEW: "n" }));

    expect(destination.secret("API_KEY")?.policy).toBe("- pipeline_slug: deploy");
    expect(destination.secret("NEW")?.policy).toBeUndefined();
  });

  it.each([
    ["an invalid key", { "1BAD": "v", GOOD: "v" }, "not a valid Buildkite secret key: 1BAD"],
    ["a reserved prefix", { BK_TOKEN: "v" }, "not a valid Buildkite secret key: BK_TOKEN"],
    [
      "keys that differ only in case",
      { Token: "a", TOKEN: "b" },
      "Secrets Token, TOKEN would be the same Buildkite secret"
    ],
    ["a value over 32767 bytes", { BIG: "é".repeat(16_384) }, "The value of BIG is larger than the 32767 bytes"]
  ])("refuses %s before writing anything", async (_label, secrets, message) => {
    fakeBuildkite({});

    const sync = BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf(secrets));

    await expect(sync).rejects.toThrow(message);
    await expect(sync).rejects.toMatchObject({ shouldRetry: false });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("names the secret and doesn't retry when Buildkite refuses a write", async () => {
    fakeBuildkite({});
    requestMock.mockImplementation(async ({ method }: { method: string }) => {
      if (method === "GET") return { data: [], headers: {} };
      throw axiosErrorWithStatus(403, { message: "Forbidden" });
    });

    const sync = BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "v" }));

    await expect(sync).rejects.toThrow("Failed to write Buildkite secret 'API_KEY': Forbidden");
    await expect(sync).rejects.toBeInstanceOf(SecretSyncError);
    await expect(sync).rejects.toMatchObject({ secretKey: "API_KEY", shouldRetry: false });
  });

  it("extends the sync's lock before waiting out a rate limit", async () => {
    vi.useFakeTimers();
    const destination = fakeBuildkite({});
    const write = requestMock.getMockImplementation()!;
    requestMock.mockImplementationOnce(write).mockRejectedValueOnce(axiosErrorWithStatus(429, { reset: 1 }));
    const extendLockForWait = vi.fn(async () => undefined);

    const sync = BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "v" }), extendLockForWait);
    await vi.runAllTimersAsync();
    await sync;
    vi.useRealTimers();

    expect(extendLockForWait).toHaveBeenCalledTimes(1);
    expect(destination()).toEqual({ API_KEY: "v" });
  });

  it("stops instead of waiting when the lock can't be extended", async () => {
    const destination = fakeBuildkite({});
    const write = requestMock.getMockImplementation()!;
    requestMock.mockImplementationOnce(write).mockRejectedValueOnce(axiosErrorWithStatus(429, { reset: 1 }));
    const extendLockForWait = vi.fn(async () => {
      throw new Error("lock expired");
    });

    const sync = BuildkiteSyncFns.syncSecrets(syncWith(), payloadOf({ API_KEY: "v" }), extendLockForWait);

    await expect(sync).rejects.toThrow("because another run of this sync may have started");
    await expect(sync).rejects.toMatchObject({ shouldRetry: true });
    expect(destination()).toEqual({});
  });
});

describe("BuildkiteSyncFns.removeSecrets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes only the secrets in the payload", async () => {
    const destination = fakeBuildkite({ A: "a", B: "b" });

    await BuildkiteSyncFns.removeSecrets(syncWith(), payloadOf({ A: "a", MISSING: "m" }));

    expect(destination()).toEqual({ B: "b" });
  });
});
