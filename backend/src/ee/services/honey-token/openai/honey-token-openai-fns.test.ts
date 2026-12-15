import { AxiosError, AxiosHeaders } from "axios";
import { vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";

import {
  createOpenAIHoneyTokenServiceAccount,
  createOpenAIProject,
  deleteOpenAIHoneyTokenServiceAccount,
  getOpenAIProject,
  getOpenAIProjectApiKey,
  listOpenAIHoneyTokenProjects,
  listOpenAIProjectApiKeys,
  lockDownOpenAIProject,
  OpenAIRequestError,
  toOpenAIHoneyTokenProjectName
} from "./honey-token-openai-fns";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const get = vi.fn();
const post = vi.fn();
const del = vi.fn();
vi.mock("@app/lib/config/request", () => ({
  request: {
    get: (...args: unknown[]) => get(...args) as unknown,
    post: (...args: unknown[]) => post(...args) as unknown,
    delete: (...args: unknown[]) => del(...args) as unknown
  }
}));

const openAIError = (status: number, code?: string, message = "OpenAI error") =>
  new AxiosError(message, String(status), undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: { message, code } }
  });

const ADMIN_KEY = "sk-admin-test";
const PROJECT_ID = "proj_decoys";

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  del.mockReset();
});

describe("lockDownOpenAIProject", () => {
  test("follows every page and zeroes only the limits that are not already 0", async () => {
    get
      .mockResolvedValueOnce({
        data: {
          data: [
            { id: "rl-gpt-4o-mini", model: "gpt-4o-mini", max_requests_per_1_minute: 3000, max_tokens_per_1_minute: 0 },
            { id: "rl-default", model: "default", max_requests_per_1_minute: 0, max_tokens_per_1_minute: 0 }
          ],
          has_more: true,
          last_id: "rl-default"
        }
      })
      .mockResolvedValueOnce({
        data: {
          data: [{ id: "rl-gpt-5", model: "gpt-5", max_requests_per_1_minute: 0, batch_1_day_max_input_tokens: 5 }],
          has_more: false,
          last_id: "rl-gpt-5"
        }
      });
    post.mockResolvedValue({ data: {} });

    await expect(lockDownOpenAIProject(ADMIN_KEY, PROJECT_ID)).resolves.toEqual({ updatedCount: 2, notUpdatable: [] });

    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][1]).toMatchObject({ params: { limit: 100, after: "rl-default" } });
    expect(post.mock.calls.map((call: unknown[]) => [String(call[0]).split("/rate_limits/")[1], call[1]])).toEqual([
      ["rl-gpt-4o-mini", { max_requests_per_1_minute: 0 }],
      ["rl-gpt-5", { batch_1_day_max_input_tokens: 0 }]
    ]);
  });

  test("reports the limits OpenAI does not allow changing instead of failing", async () => {
    get.mockResolvedValueOnce({
      data: {
        data: [{ id: "rl-ft:gpt-4o-mini", model: "ft:gpt-4o-mini", max_requests_per_1_minute: 5000 }],
        has_more: false
      }
    });
    post.mockRejectedValueOnce(openAIError(400, "rate_limit_not_updatable"));

    await expect(lockDownOpenAIProject(ADMIN_KEY, PROJECT_ID)).resolves.toEqual({
      updatedCount: 0,
      notUpdatable: ["ft:gpt-4o-mini"]
    });
  });

  test("fails on any other rejected update", async () => {
    get.mockResolvedValueOnce({
      data: { data: [{ id: "rl-gpt-5", model: "gpt-5", max_requests_per_1_minute: 10 }], has_more: false }
    });
    post.mockRejectedValueOnce(openAIError(403, undefined, "insufficient permissions"));

    await expect(lockDownOpenAIProject(ADMIN_KEY, PROJECT_ID)).rejects.toBeInstanceOf(OpenAIRequestError);
  });
});

describe("OpenAI request errors", () => {
  test("keep the status and OpenAI's message but not the request, which carries the admin API key", async () => {
    get.mockRejectedValueOnce(openAIError(401, "invalid_api_key", "Incorrect API key provided"));

    const error = (await getOpenAIProject(ADMIN_KEY, PROJECT_ID).catch((err: unknown) => err)) as OpenAIRequestError;

    expect(error).toBeInstanceOf(OpenAIRequestError);
    expect(error.status).toBe(401);
    expect(error.message).toBe("Incorrect API key provided");
    expect(JSON.stringify({ ...error, stack: error.stack })).not.toContain(ADMIN_KEY);
  });
});

describe("createOpenAIHoneyTokenServiceAccount", () => {
  test("creates the account with the lowest spend limit and returns its key", async () => {
    post.mockResolvedValueOnce({
      data: { id: "user-sa", api_key: { id: "key_decoy", value: "sk-svcacct-decoy" } }
    });

    await expect(createOpenAIHoneyTokenServiceAccount(ADMIN_KEY, PROJECT_ID)).resolves.toEqual({
      apiKey: "sk-svcacct-decoy",
      keyId: "key_decoy",
      serviceAccountId: "user-sa"
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      spend_limit: { threshold_amount: 1, currency: "USD", interval: "month" }
    });
  });

  test("names the provider in the error, without the admin key", async () => {
    post.mockRejectedValueOnce(openAIError(429, undefined, "Too many service accounts"));

    const error = (await createOpenAIHoneyTokenServiceAccount(ADMIN_KEY, PROJECT_ID).catch(
      (err: unknown) => err
    )) as Error;
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toContain("Too many service accounts");
    expect(error.message).not.toContain(ADMIN_KEY);
  });
});

describe("deleteOpenAIHoneyTokenServiceAccount", () => {
  test("treats an account that is already gone as revoked", async () => {
    del.mockRejectedValueOnce(openAIError(404));
    await expect(deleteOpenAIHoneyTokenServiceAccount(ADMIN_KEY, PROJECT_ID, "user-sa")).resolves.toBeUndefined();
  });

  test("treats an account in an archived project as revoked", async () => {
    del.mockRejectedValueOnce(openAIError(400, "project_archived"));
    await expect(deleteOpenAIHoneyTokenServiceAccount(ADMIN_KEY, PROJECT_ID, "user-sa")).resolves.toBeUndefined();
  });

  test("surfaces any other failure so the caller retries", async () => {
    del.mockRejectedValueOnce(openAIError(500, undefined, "server error"));
    await expect(deleteOpenAIHoneyTokenServiceAccount(ADMIN_KEY, PROJECT_ID, "user-sa")).rejects.toBeInstanceOf(
      BadRequestError
    );
  });
});

describe("project API keys", () => {
  test("listing follows the cursor until OpenAI says there are no more", async () => {
    get
      .mockResolvedValueOnce({
        data: { data: [{ id: "key_a", last_used_at: null }], has_more: true, last_id: "key_a" }
      })
      .mockResolvedValueOnce({ data: { data: [{ id: "key_b", last_used_at: 1797260940 }], has_more: false } });

    await expect(listOpenAIProjectApiKeys(ADMIN_KEY, PROJECT_ID)).resolves.toEqual([
      { id: "key_a", last_used_at: null },
      { id: "key_b", last_used_at: 1797260940 }
    ]);
  });

  test("a key that no longer exists reads as null", async () => {
    get.mockRejectedValueOnce(openAIError(404, "object_not_found"));
    await expect(getOpenAIProjectApiKey(ADMIN_KEY, PROJECT_ID, "key_gone")).resolves.toBeNull();
  });
});

describe("createOpenAIProject", () => {
  test("creates the project with the given name", async () => {
    post.mockResolvedValueOnce({ data: { id: "proj_new", name: "[infisical-honey-tokens] decoys" } });

    await expect(createOpenAIProject(ADMIN_KEY, "[infisical-honey-tokens] decoys")).resolves.toEqual({
      id: "proj_new",
      name: "[infisical-honey-tokens] decoys"
    });
    expect(post).toHaveBeenCalledWith(
      expect.stringContaining("/organization/projects"),
      { name: "[infisical-honey-tokens] decoys" },
      expect.anything()
    );
  });
});

describe("honey token project names", () => {
  test("adds the prefix to a name that lacks it, and keeps one that has it", () => {
    expect(toOpenAIHoneyTokenProjectName("prod decoys")).toBe("[infisical-honey-tokens] prod decoys");
    expect(toOpenAIHoneyTokenProjectName("[infisical-honey-tokens] decoys")).toBe("[infisical-honey-tokens] decoys");
  });

  test("lists only active projects whose names carry the prefix", async () => {
    get.mockResolvedValueOnce({
      data: {
        object: "list",
        has_more: false,
        data: [
          { id: "proj_ht", name: "[infisical-honey-tokens] decoys", status: "active" },
          { id: "proj_ht_archived", name: "[infisical-honey-tokens] decoys old", status: "archived" },
          { id: "proj_app", name: "Production apps", status: "active" }
        ]
      }
    });

    await expect(listOpenAIHoneyTokenProjects(ADMIN_KEY)).resolves.toEqual([
      { id: "proj_ht", name: "[infisical-honey-tokens] decoys" }
    ]);
  });
});
