import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";

import { VercelEnvironmentType, VercelSyncScope } from "./vercel-sync-enums";
import { VercelSyncFns } from "./vercel-sync-fns";
import { TVercelSyncWithCredentials } from "./vercel-sync-types";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

const { get, post, patch, del, matchesSchema } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
  matchesSchema: vi.fn()
}));
vi.mock("@app/lib/config/request", () => ({
  request: { get, post, patch, delete: del },
  isRetryableRequestError: () => true
}));
vi.mock("@app/services/secret-sync/secret-sync-fns", () => ({ matchesSchema }));

const sync = {
  destinationConfig: { scope: VercelSyncScope.Project, app: "project", env: VercelEnvironmentType.Production },
  connection: { credentials: { apiToken: "test-token" } },
  syncOptions: { disableSecretDeletion: false }
} as TVercelSyncWithCredentials;

const payloadOf = (keys: string[]) =>
  ({
    flatten: () => Object.fromEntries(keys.map((key) => [key, { value: `${key}-value` }]))
  }) as unknown as TSecretSyncPayload;

const httpError = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new AxiosError("request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers,
    config: { headers: new AxiosHeaders() },
    data
  });

const record = (key: string, extra: Record<string, unknown> = {}) => ({
  id: `id-${key}`,
  key,
  value: "ciphertext",
  type: "encrypted",
  target: [VercelEnvironmentType.Production],
  ...extra
});

beforeEach(() => {
  for (const fn of [get, post, patch, del, matchesSchema]) fn.mockReset();
  matchesSchema.mockReturnValue(true);
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Vercel retry error handling", () => {
  beforeEach(() => vi.useFakeTimers());
  it.each([new AxiosError("connection reset", "ECONNRESET"), new Error("unexpected failure")])(
    "preserves errors without an HTTP response: %s",
    async (error) => {
      get.mockRejectedValue(error);
      await expect(VercelSyncFns.getSecrets(sync)).rejects.toBe(error);
      expect(get).toHaveBeenCalledTimes(1);
    }
  );
  const rateLimitError = (headers: Record<string, string> = {}) => httpError(429, {}, headers);
  it("still retries HTTP 429s and returns recovered results", async () => {
    get.mockRejectedValueOnce(rateLimitError()).mockResolvedValue({ data: { envs: [] } });
    const result = VercelSyncFns.getSecrets(sync);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({});
    expect(get).toHaveBeenCalledTimes(2);
  });
  it("preserves the HTTP error when retries are exhausted", async () => {
    const error = rateLimitError();
    get.mockRejectedValue(error);
    const assertion = expect(VercelSyncFns.getSecrets(sync)).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await assertion;
    expect(get).toHaveBeenCalledTimes(6);
  });
  it.each([
    ["seconds", () => "5", 0, 5000],
    ["an HTTP date", () => new Date(Date.now() + 5000).toUTCString(), 0, 5000],
    ["more than the cap", () => "3600", 0, 60000],
    ["unparseable", () => "soon", 0, 60000],
    ["zero", () => "0", 0, 3000],
    ["an already elapsed HTTP date", () => new Date(Date.now() - 5000).toUTCString(), 0, 3000],
    ["seconds, with the largest jitter", () => "5", 1, 7500],
    ["more than the cap, with the largest jitter", () => "3600", 1, 90000]
  ])("waits for Retry-After given as %s", async (_, retryAfter, random, expectedDelayMs) => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    vi.spyOn(Math, "random").mockReturnValue(random);
    get
      .mockRejectedValueOnce(rateLimitError({ "retry-after": retryAfter() }))
      .mockResolvedValue({ data: { envs: [] } });
    const result = VercelSyncFns.getSecrets(sync);
    await vi.advanceTimersByTimeAsync(expectedDelayMs - 1);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({});
    expect(get).toHaveBeenCalledTimes(2);
  });
  it("retries a write refused because another update to the project is in progress", async () => {
    get.mockResolvedValue({ data: { envs: [] } });
    post
      .mockRejectedValueOnce(httpError(400, { error: { code: "envs_ongoing_update", message: "ongoing" } }))
      .mockResolvedValue({ data: { failed: [] } });
    const result = VercelSyncFns.syncSecrets(sync, payloadOf(["API_KEY"]));
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBeUndefined();
    expect(post).toHaveBeenCalledTimes(2);
  });
  it("leaves 429s to its own retry and lets the client retry only other failures", async () => {
    get.mockResolvedValue({ data: { envs: [] } });
    post.mockResolvedValue({ data: { failed: [] } });
    await VercelSyncFns.syncSecrets(sync, payloadOf(["API_KEY"]));
    const { retryCondition } = (
      post.mock.calls[0][2] as { "axios-retry": { retryCondition: (e: AxiosError) => boolean } }
    )["axios-retry"];
    expect(retryCondition(httpError(429, {}))).toBe(false);
    expect(retryCondition(httpError(503, {}))).toBe(true);
  });
});

describe("Vercel errors that retrying can't fix", () => {
  const vercelError = (code: string) => httpError(400, { error: { code, message: "Vercel rejected the request" } });
  it.each([
    ["BAD_REQUEST", false],
    ["env_key_invalid_characters", false],
    ["envs_size_too_large", false],
    ["some_other_error", true]
  ])("sets shouldRetry and the message when a create fails with %s", async (code, shouldRetry) => {
    get.mockResolvedValue({ data: { envs: [] } });
    post.mockRejectedValue(vercelError(code));
    const error = await VercelSyncFns.syncSecrets(sync, payloadOf(["API_KEY"])).catch((err: unknown) => err);
    expect(error).toMatchObject({
      shouldRetry,
      secretKey: "API_KEY",
      message: shouldRetry ? "" : "Vercel rejected the request"
    });
  });
  it("stops retrying a read that fails with a listed code", async () => {
    get.mockRejectedValue(vercelError("bad_request"));
    const result = VercelSyncFns.getSecrets(sync);
    await expect(result).rejects.toBeInstanceOf(SecretSyncError);
    await expect(result).rejects.toMatchObject({ shouldRetry: false });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("Vercel project sync batching", () => {
  it("refuses names Vercel can't accept before writing anything", async () => {
    const error = await VercelSyncFns.syncSecrets(sync, payloadOf(["GOOD", "1_STARTS_WITH_DIGIT", "HAS-DASH"])).catch(
      (e: unknown) => e
    );

    expect(error).toMatchObject({ secretKey: "1_STARTS_WITH_DIGIT", shouldRetry: false });
    expect((error as Error).message).toContain('"1_STARTS_WITH_DIGIT", "HAS-DASH"');
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("upserts every key in batches of 100 without reading values", async () => {
    const keys = Array.from({ length: 250 }, (_, i) => `KEY_${i}`);
    get.mockResolvedValue({ data: { envs: [record("KEY_0")] } });
    post.mockResolvedValue({ data: { failed: [] } });

    await VercelSyncFns.syncSecrets(sync, payloadOf(keys));

    expect(get).toHaveBeenCalledTimes(1);
    expect(post.mock.calls.map(([, body]) => (body as unknown[]).length)).toEqual([100, 100, 50]);
    expect(post.mock.calls[0][0]).toContain("upsert=true");
    expect((post.mock.calls[0][1] as unknown[])[0]).toEqual({
      key: "KEY_0",
      value: "KEY_0-value",
      type: "encrypted",
      target: [VercelEnvironmentType.Production],
      customEnvironmentIds: []
    });
    expect(del).not.toHaveBeenCalled();
  });

  it("keeps an owned record's comment and plain type, and writes sensitive when configured", async () => {
    get.mockResolvedValue({
      data: { envs: [record("PLAIN", { type: "plain", comment: "keep me" }), record("SENS", { type: "sensitive" })] }
    });
    post.mockResolvedValue({ data: { failed: [] } });
    del.mockResolvedValue({ data: {} });

    await VercelSyncFns.syncSecrets(sync, payloadOf(["PLAIN", "SENS"]));
    expect(post.mock.calls[0][1]).toEqual([
      expect.objectContaining({ key: "PLAIN", type: "plain", comment: "keep me" }),
      expect.objectContaining({ key: "SENS", type: "encrypted" })
    ]);

    post.mockClear();
    const sensitiveSync = {
      ...sync,
      destinationConfig: { ...sync.destinationConfig, sensitive: true }
    } as TVercelSyncWithCredentials;
    await VercelSyncFns.syncSecrets(sensitiveSync, payloadOf(["PLAIN"]));
    expect(post.mock.calls[0][1]).toEqual([expect.objectContaining({ key: "PLAIN", type: "sensitive" })]);
  });

  it("sends the custom environment and preview branch scope", async () => {
    get.mockResolvedValue({ data: { envs: [] } });
    post.mockResolvedValue({ data: { failed: [] } });

    const customEnvSync = { ...sync, destinationConfig: { ...sync.destinationConfig, env: "env_custom" } };
    await VercelSyncFns.syncSecrets(customEnvSync as TVercelSyncWithCredentials, payloadOf(["A"]));
    expect(post.mock.calls[0][1]).toEqual([
      expect.objectContaining({ target: [], customEnvironmentIds: ["env_custom"] })
    ]);

    const branchSync = {
      ...sync,
      destinationConfig: { ...sync.destinationConfig, env: VercelEnvironmentType.Preview, branch: "feat" }
    };
    await VercelSyncFns.syncSecrets(branchSync as TVercelSyncWithCredentials, payloadOf(["A"]));
    expect(post.mock.calls[1][1]).toEqual([
      expect.objectContaining({ target: [VercelEnvironmentType.Preview], gitBranch: "feat" })
    ]);
  });

  it("reports per-item failures after writing the rest of the batch", async () => {
    get.mockResolvedValue({ data: { envs: [] } });
    post.mockResolvedValue({
      data: {
        failed: [
          { error: { code: "env_key_invalid_characters", message: "Invalid name", envVarKey: "BAD_1" } },
          { error: { code: "env_key_invalid_characters", message: "Invalid name", envVarKey: "BAD_2" } }
        ]
      }
    });

    const error = await VercelSyncFns.syncSecrets(sync, payloadOf(["OK", "BAD_1", "BAD_2"])).catch((e: unknown) => e);

    expect(error).toMatchObject({ secretKey: "BAD_1", shouldRetry: false, message: "Invalid name (1 more failed)" });
    expect(del).not.toHaveBeenCalled();
  });

  it("treats a 400 that lists every item as failed the same way, and retries when any failure can recover", async () => {
    get.mockResolvedValue({ data: { envs: [] } });
    post.mockRejectedValue(
      httpError(400, {
        error: { code: "bad_request" },
        failed: [
          { error: { code: "bad_request", message: "Branch not found", envVarKey: "A" } },
          { error: { code: "something_transient", message: "Try again", envVarKey: "B" } }
        ]
      })
    );

    const error = await VercelSyncFns.syncSecrets(sync, payloadOf(["A", "B"])).catch((e: unknown) => e);

    expect(error).toMatchObject({ secretKey: "A", shouldRetry: true, message: "Branch not found (1 more failed)" });
  });

  it("deletes only stale records this sync owns, in one batch", async () => {
    get.mockResolvedValue({
      data: {
        envs: [
          record("KEEP"),
          record("STALE_1"),
          record("STALE_2"),
          record("MERGED", { target: [VercelEnvironmentType.Production, VercelEnvironmentType.Preview] })
        ]
      }
    });
    post.mockResolvedValue({ data: { failed: [] } });
    del.mockResolvedValue({ data: {} });

    await VercelSyncFns.syncSecrets(sync, payloadOf(["KEEP"]));

    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0][0]).toContain("/v1/projects/project/env");
    expect((del.mock.calls[0][1] as { data: unknown }).data).toEqual({ ids: ["id-STALE_1", "id-STALE_2"] });
  });

  it("treats a delete of variables that are already gone as done", async () => {
    get.mockResolvedValue({ data: { envs: [record("STALE")] } });
    del.mockRejectedValue(httpError(404, { error: { code: "not_found" } }));

    await expect(VercelSyncFns.syncSecrets(sync, payloadOf([]))).resolves.toBeUndefined();
  });

  describe("records created through a Vercel integration", () => {
    const fromIntegration = (key: string, extra: Record<string, unknown> = {}) =>
      record(key, { configurationId: "icfg_old", ...extra });
    const serve = (envs: ReturnType<typeof record>[], values: Record<string, string>) =>
      get.mockImplementation(async (url: string) => {
        const id = url.match(/\/env\/([^?]+)/)?.[1];
        if (!id) return { data: { envs } };
        const secret = envs.find((env) => env.id === id)!;
        return { data: { ...secret, value: values[secret.key] } };
      });

    it("updates them by id only when the value changed, and upserts the rest", async () => {
      serve([fromIntegration("CHANGED"), fromIntegration("SAME"), record("OWN")], {
        CHANGED: "old",
        SAME: "SAME-value"
      });
      post.mockResolvedValue({ data: { failed: [] } });
      patch.mockResolvedValue({ data: {} });

      await VercelSyncFns.syncSecrets(sync, payloadOf(["CHANGED", "SAME", "OWN", "NEW"]));

      expect(post.mock.calls[0][1]).toEqual([
        expect.objectContaining({ key: "OWN" }),
        expect.objectContaining({ key: "NEW" })
      ]);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(patch.mock.calls[0][0]).toContain("/v9/projects/project/env/id-CHANGED");
      expect(patch.mock.calls[0][1]).toEqual(
        expect.objectContaining({
          key: "CHANGED",
          value: "CHANGED-value",
          type: "encrypted",
          target: [VercelEnvironmentType.Production]
        })
      );
      expect(del).not.toHaveBeenCalled();
    });

    it("always writes a sensitive one, since its value can't be read back", async () => {
      serve([fromIntegration("SENS", { type: "sensitive" })], {});
      post.mockResolvedValue({ data: { failed: [] } });
      patch.mockResolvedValue({ data: {} });
      const sensitiveSync = {
        ...sync,
        destinationConfig: { ...sync.destinationConfig, sensitive: true }
      } as TVercelSyncWithCredentials;

      await VercelSyncFns.syncSecrets(sensitiveSync, payloadOf(["SENS"]));

      expect(get).toHaveBeenCalledTimes(1);
      expect(patch.mock.calls[0][1]).toEqual({
        value: "SENS-value",
        type: "sensitive",
        target: [VercelEnvironmentType.Production],
        customEnvironmentIds: []
      });
    });

    it("replaces one that has to become sensitive before upserting it", async () => {
      serve([fromIntegration("A", { comment: "keep me" })], {});
      del.mockResolvedValue({ data: {} });
      post.mockResolvedValue({ data: { failed: [] } });
      const sensitiveSync = {
        ...sync,
        destinationConfig: { ...sync.destinationConfig, sensitive: true }
      } as TVercelSyncWithCredentials;

      await VercelSyncFns.syncSecrets(sensitiveSync, payloadOf(["A"]));

      expect((del.mock.calls[0][1] as { data: unknown }).data).toEqual({ ids: ["id-A"] });
      expect(del.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
      expect(post.mock.calls[0][1]).toEqual([
        expect.objectContaining({ key: "A", type: "sensitive", comment: "keep me" })
      ]);
      expect(patch).not.toHaveBeenCalled();
    });

    it("replaces a few at a time, recreating each batch before deleting the next or writing other keys", async () => {
      const keys = Array.from({ length: 12 }, (_, i) => `KEY_${i}`);
      serve(
        keys.map((key) => fromIntegration(key)),
        {}
      );
      del.mockResolvedValue({ data: {} });
      post.mockResolvedValueOnce({ data: { failed: [] } }).mockResolvedValueOnce({
        data: { failed: [{ error: { code: "envs_size_too_large", message: "Too large", envVarKey: "KEY_10" } }] }
      });
      const sensitiveSync = {
        ...sync,
        destinationConfig: { ...sync.destinationConfig, sensitive: true }
      } as TVercelSyncWithCredentials;

      const error = await VercelSyncFns.syncSecrets(sensitiveSync, payloadOf([...keys, "UNRELATED"])).catch(
        (e: unknown) => e
      );

      expect(error).toMatchObject({ secretKey: "KEY_10", shouldRetry: false });
      expect(del.mock.calls.map((call) => (call[1] as { data: { ids: string[] } }).data.ids.length)).toEqual([10, 2]);
      expect(post.mock.calls.map((call) => (call[1] as { key: string }[]).map((item) => item.key))).toEqual([
        keys.slice(0, 10),
        keys.slice(10)
      ]);
      expect(del.mock.invocationCallOrder[1]).toBeGreaterThan(post.mock.invocationCallOrder[0]);
    });

    it("detaches this environment from one that covers others, leaving their value, before upserting", async () => {
      serve(
        [
          fromIntegration("SHARED", { target: [VercelEnvironmentType.Production, VercelEnvironmentType.Preview] }),
          fromIntegration("OTHER_ENVS", { target: [VercelEnvironmentType.Preview, VercelEnvironmentType.Development] })
        ],
        {}
      );
      patch.mockResolvedValue({ data: {} });
      post.mockResolvedValue({ data: { failed: [] } });

      await VercelSyncFns.syncSecrets(sync, payloadOf(["SHARED", "OTHER_ENVS"]));

      expect(patch).toHaveBeenCalledTimes(1);
      expect(patch.mock.calls[0][0]).toContain("/env/id-SHARED");
      expect(patch.mock.calls[0][1]).toEqual({
        key: "SHARED",
        type: "encrypted",
        target: [VercelEnvironmentType.Preview],
        customEnvironmentIds: []
      });
      expect(patch.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
      expect(post.mock.calls.map((call) => call[1] as unknown)).toEqual([
        [expect.objectContaining({ key: "SHARED", target: [VercelEnvironmentType.Production] })],
        [expect.objectContaining({ key: "OTHER_ENVS", target: [VercelEnvironmentType.Production] })]
      ]);
    });

    it("detaches a few at a time, rewriting each batch before detaching the next or writing other keys", async () => {
      const keys = Array.from({ length: 12 }, (_, i) => `KEY_${i}`);
      serve(
        keys.map((key) =>
          fromIntegration(key, { target: [VercelEnvironmentType.Production, VercelEnvironmentType.Preview] })
        ),
        {}
      );
      patch.mockResolvedValue({ data: {} });
      post.mockResolvedValueOnce({
        data: { failed: [{ error: { code: "envs_size_too_large", message: "Too large", envVarKey: "KEY_3" } }] }
      });

      const error = await VercelSyncFns.syncSecrets(sync, payloadOf([...keys, "UNRELATED"])).catch((e: unknown) => e);

      expect(error).toMatchObject({ secretKey: "KEY_3", shouldRetry: false });
      expect(patch.mock.calls.map((call) => (call[0] as string).match(/\/env\/([^?]+)/)?.[1])).toEqual(
        keys.slice(0, 10).map((key) => `id-${key}`)
      );
      expect(post.mock.calls.map((call) => (call[1] as { key: string }[]).map((item) => item.key))).toEqual([
        keys.slice(0, 10)
      ]);
    });

    it("names the key of a failed update", async () => {
      serve([fromIntegration("A")], { A: "old" });
      post.mockResolvedValue({ data: { failed: [] } });
      patch.mockRejectedValue(httpError(400, { error: { code: "bad_request", message: "Nope" } }));

      const error = await VercelSyncFns.syncSecrets(sync, payloadOf(["A"])).catch((e: unknown) => e);

      expect(error).toMatchObject({ secretKey: "A", shouldRetry: false, message: "Nope" });
    });
  });

  it("removes secrets without reading their values", async () => {
    get.mockResolvedValue({ data: { envs: [record("A"), record("B")] } });
    del.mockResolvedValue({ data: {} });

    await VercelSyncFns.removeSecrets(sync, payloadOf(["A"]));

    expect(get).toHaveBeenCalledTimes(1);
    expect((del.mock.calls[0][1] as { data: unknown }).data).toEqual({ ids: ["id-A"] });
  });
});

describe("Vercel team sync", () => {
  const teamSync = {
    destinationConfig: {
      scope: VercelSyncScope.Team,
      teamId: "team",
      targetEnvironments: [VercelEnvironmentType.Preview],
      applyToAllCustomEnvironments: false,
      targetProjects: ["prj"]
    },
    connection: { credentials: { apiToken: "test-token" } },
    syncOptions: { disableSecretDeletion: false }
  } as unknown as TVercelSyncWithCredentials;
  const shared = (key: string, createdAt: number) => ({
    id: `id-${key}`,
    key,
    value: null,
    type: "encrypted",
    target: [VercelEnvironmentType.Preview],
    projectId: ["prj"],
    applyToAllCustomEnvironments: false,
    createdAt
  });

  it("reads every variable sharing a page's last millisecond, even across several pages", async () => {
    get
      .mockResolvedValueOnce({ data: { data: [shared("A", 3), shared("B", 2)], pagination: { next: 2 } } })
      .mockResolvedValueOnce({ data: { data: [shared("C", 2), shared("D", 2)], pagination: { next: 2 } } })
      .mockResolvedValueOnce({ data: { data: [shared("E", 2), shared("F", 1)], pagination: { next: 1 } } })
      .mockResolvedValueOnce({ data: { data: [shared("G", 1)], pagination: { next: null } } });
    patch.mockResolvedValue({ data: { failed: [] } });

    await VercelSyncFns.syncSecrets(teamSync, payloadOf(["A", "B", "C", "D", "E", "F", "G"]));

    expect(get.mock.calls.map(([, config]) => (config as { params: object }).params)).toEqual([
      { limit: 50 },
      { limit: 50, until: 3, exclude_ids: "id-B" },
      { limit: 50, until: 3, exclude_ids: "id-B,id-C,id-D" },
      { limit: 50, until: 2, exclude_ids: "id-F" }
    ]);
    expect(post).not.toHaveBeenCalled();
    expect(Object.keys((patch.mock.calls[0][1] as { updates: object }).updates)).toEqual([
      "id-A",
      "id-B",
      "id-C",
      "id-D",
      "id-E",
      "id-F",
      "id-G"
    ]);
  });

  it("turns sensitive on with an update, without deleting anything", async () => {
    get.mockResolvedValue({ data: { data: [shared("A", 1)], pagination: { next: null } } });
    patch.mockResolvedValue({ data: { failed: [] } });
    const sensitiveSync = {
      ...teamSync,
      destinationConfig: { ...teamSync.destinationConfig, sensitive: true }
    } as TVercelSyncWithCredentials;

    await VercelSyncFns.syncSecrets(sensitiveSync, payloadOf(["A"]));

    expect(del).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect((patch.mock.calls[0][1] as { updates: Record<string, unknown> }).updates["id-A"]).toMatchObject({
      type: "sensitive",
      value: "A-value"
    });
  });

  it("turns sensitive off by deleting a few records at a time, just before recreating them", async () => {
    const owned = Array.from({ length: 150 }, (_, i) => ({ ...shared(`KEY_${i}`, 1), type: "sensitive" }));
    get.mockResolvedValue({ data: { data: owned, pagination: { next: null } } });
    const order: string[] = [];
    del.mockImplementation(async (_url: string, config: { data: { ids: string[] } }) => {
      order.push(`delete ${config.data.ids.length}`);
      return { data: { failed: [] } };
    });
    post.mockImplementation(async (_url: string, body: { evs: unknown[] }) => {
      order.push(`create ${body.evs.length}`);
      return { data: { failed: [] } };
    });

    await VercelSyncFns.syncSecrets(teamSync, payloadOf(owned.map((v) => v.key)));

    expect(order).toEqual(Array.from({ length: 15 }, () => ["delete 10", "create 10"]).flat());
  });

  it("updates in batches of 50 and creates in batches of 100", async () => {
    const owned = Array.from({ length: 120 }, (_, i) => shared(`OWNED_${i}`, 1));
    get.mockResolvedValue({ data: { data: owned, pagination: { next: null } } });
    patch.mockResolvedValue({ data: { failed: [] } });
    post.mockResolvedValue({ data: { failed: [] } });

    const newKeys = Array.from({ length: 150 }, (_, i) => `NEW_${i}`);
    await VercelSyncFns.syncSecrets(teamSync, payloadOf([...owned.map((v) => v.key), ...newKeys]));

    expect(patch.mock.calls.map(([, body]) => Object.keys((body as { updates: object }).updates).length)).toEqual([
      50, 50, 20
    ]);
    expect(post.mock.calls.map(([, body]) => (body as { evs: unknown[] }).evs.length)).toEqual([100, 50]);
  });

  it("names the key of a failed update from its id", async () => {
    get.mockResolvedValue({ data: { data: [shared("A", 1), shared("B", 1)], pagination: { next: null } } });
    patch.mockResolvedValue({
      data: { failed: [{ id: "id-B", error: { code: "some_error", message: "Vercel said no" } }] }
    });

    const error = await VercelSyncFns.syncSecrets(teamSync, payloadOf(["A", "B"])).catch((e: unknown) => e);

    expect(error).toMatchObject({
      secretKey: "B",
      shouldRetry: false,
      message: "Failed to update shared env var: Vercel said no"
    });
  });
});
