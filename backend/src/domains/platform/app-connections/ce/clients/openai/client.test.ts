import { AxiosError, AxiosHeaders } from "axios";
import { vi } from "vitest";

import { OpenAIClient } from "./client";
import { OpenAIRequestError } from "./errors";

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
const client = new OpenAIClient({ credentials: { apiKey: ADMIN_KEY } });

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  del.mockReset();
});

describe("OpenAI request errors", () => {
  test("keep the status and OpenAI's message but not the request, which carries the admin API key", async () => {
    get.mockRejectedValueOnce(openAIError(401, "invalid_api_key", "Incorrect API key provided"));

    const error = (await client.getProject(PROJECT_ID).catch((err: unknown) => err)) as OpenAIRequestError;

    expect(error).toBeInstanceOf(OpenAIRequestError);
    expect(error.status).toBe(401);
    expect(error.message).toBe("Incorrect API key provided");
    expect(JSON.stringify({ ...error, stack: error.stack })).not.toContain(ADMIN_KEY);
  });
});

describe("project API keys", () => {
  test("listing follows the cursor until OpenAI says there are no more", async () => {
    get
      .mockResolvedValueOnce({
        data: { data: [{ id: "key_a", last_used_at: null }], has_more: true, last_id: "key_a" }
      })
      .mockResolvedValueOnce({ data: { data: [{ id: "key_b", last_used_at: 1797260940 }], has_more: false } });

    await expect(client.listApiKeys(PROJECT_ID)).resolves.toEqual([
      { id: "key_a", last_used_at: null },
      { id: "key_b", last_used_at: 1797260940 }
    ]);
  });
});

describe("createProject", () => {
  test("creates the project with the given name", async () => {
    post.mockResolvedValueOnce({ data: { id: "proj_new", name: "Honey Tokens" } });

    await expect(client.createProject("Honey Tokens")).resolves.toEqual({
      id: "proj_new",
      name: "Honey Tokens"
    });
    expect(post).toHaveBeenCalledWith(
      expect.stringContaining("/organization/projects"),
      { name: "Honey Tokens" },
      expect.anything()
    );
  });
});

describe("creates", () => {
  test("are never retried, so a lost response can't create a second project or service account", async () => {
    post.mockResolvedValue({ data: { id: "x", api_key: { id: "key_x", value: "sk-x" } } });

    await client.createProject("Honey Tokens");
    await client.createServiceAccount(PROJECT_ID, { name: "inf-ht-1" });

    expect(post).toHaveBeenCalledTimes(2);
    for (const [, , options] of post.mock.calls) {
      expect(options).toMatchObject({ "axios-retry": { retries: 0 } });
    }
  });

  test("updating a rate limit keeps the retries, since repeating it changes nothing", async () => {
    post.mockResolvedValueOnce({ data: { id: "rl_1", model: "gpt-4o" } });

    await client.updateRateLimit(PROJECT_ID, "rl_1", { max_requests_per_1_minute: 0 });

    expect(post.mock.calls[0][2]).not.toHaveProperty("axios-retry");
  });
});
