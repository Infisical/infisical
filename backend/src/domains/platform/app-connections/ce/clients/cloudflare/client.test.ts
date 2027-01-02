import { AxiosError, AxiosHeaders } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { CloudflareClient, WORKERS_REQUEST_TIMEOUT_MS } from "./client";
import { cloudflareErrorMessage } from "./errors";

const { safeRequestMock, requestMock } = vi.hoisted(() => ({
  safeRequestMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
  requestMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() }
}));

vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  safeRequest: safeRequestMock
}));

vi.mock("@app/lib/config/request", () => ({ request: requestMock }));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT = `${API}/accounts/acct`;

const AUTH = { Authorization: "Bearer tok", Accept: "application/json" };
const AUTH_ONLY = { Authorization: "Bearer tok" };
const JSON_AUTH = { Authorization: "Bearer tok", "Content-Type": "application/json", Accept: "application/json" };
const CERT_HEADERS = { Authorization: "Bearer tok", "Content-Type": "application/json" };
const MERGE_PATCH = { ...AUTH, "Content-Type": "application/merge-patch+json" };

const client = () => new CloudflareClient({ credentials: { apiToken: "tok", accountId: "acct" } });

const allMocks = [...Object.values(safeRequestMock), ...Object.values(requestMock)];

const expectOnlyCall = (mock: (typeof allMocks)[number], ...args: unknown[]) => {
  expect(mock).toHaveBeenCalledTimes(1);
  expect(mock).toHaveBeenCalledWith(...args);
  allMocks.filter((m) => m !== mock).forEach((m) => expect(m).not.toHaveBeenCalled());
};

const axiosError = (data?: unknown, message = "Request failed with status code 403") =>
  new AxiosError(message, "ERR_BAD_REQUEST", undefined, undefined, {
    status: 403,
    statusText: "Forbidden",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data
  });

beforeEach(() => {
  allMocks.forEach((m) => m.mockReset());
  vi.mocked(logger.debug).mockReset();
});

describe("CloudflareClient safeRequest methods", () => {
  it("listPagesProjects", async () => {
    safeRequestMock.get.mockResolvedValue({ data: { result: [{ name: "p", id: "1", extra: true }] } });
    await expect(client().listPagesProjects()).resolves.toEqual([{ name: "p", id: "1" }]);
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/pages/projects`, { headers: AUTH });
  });

  it("listWorkersScripts", async () => {
    safeRequestMock.get.mockResolvedValue({ data: { result: [{ id: "w", other: 1 }] } });
    await expect(client().listWorkersScripts()).resolves.toEqual([{ id: "w" }]);
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/workers/scripts`, { headers: AUTH });
  });

  it("listPermissionGroups defaults missing scopes to an empty array", async () => {
    safeRequestMock.get.mockResolvedValue({
      data: {
        result: [
          { id: "a", name: "A", scopes: ["s"] },
          { id: "b", name: "B" }
        ]
      }
    });
    await expect(client().listPermissionGroups()).resolves.toEqual([
      { id: "a", name: "A", scopes: ["s"] },
      { id: "b", name: "B", scopes: [] }
    ]);
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/tokens/permission_groups`, { headers: AUTH });
  });

  it("createToken posts the token with a JSON content type", async () => {
    const token = {
      name: "t",
      policies: [{ effect: "allow", resources: { r: "*" }, permission_groups: [{ id: "g" }] }],
      expires_on: "2027-01-01T00:00:00Z"
    };
    safeRequestMock.post.mockResolvedValue({ data: { result: { id: "new" } } });
    await expect(client().createToken(token)).resolves.toEqual({ result: { id: "new" } });
    expectOnlyCall(safeRequestMock.post, `${ACCOUNT}/tokens`, token, {
      headers: { ...AUTH, "Content-Type": "application/json" }
    });
  });

  it("deleteToken encodes the token id", async () => {
    safeRequestMock.delete.mockResolvedValue({});
    await client().deleteToken("a/b");
    expectOnlyCall(safeRequestMock.delete, `${ACCOUNT}/tokens/a%2Fb`, { headers: AUTH });
  });

  it("verifyToken", async () => {
    safeRequestMock.get.mockResolvedValue({ data: { result: { status: "active" } } });
    await expect(client().verifyToken()).resolves.toEqual({ result: { status: "active" } });
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/tokens/verify`, { headers: AUTH });
  });

  it("getSecretsStoreQuota", async () => {
    safeRequestMock.get.mockResolvedValue({ data: { result: { secrets: { quota: 1, usage: 0 } } } });
    await expect(client().getSecretsStoreQuota()).resolves.toEqual({ result: { secrets: { quota: 1, usage: 0 } } });
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/secrets_store/quota`, { headers: AUTH });
  });

  it("createSecretsStoreSecrets posts the array as is", async () => {
    const secrets = [{ name: "N", value: "v", scopes: ["workers"] }];
    safeRequestMock.post.mockResolvedValue({});
    await client().createSecretsStoreSecrets("store/1", secrets);
    expectOnlyCall(safeRequestMock.post, `${ACCOUNT}/secrets_store/stores/store/1/secrets`, secrets, {
      headers: AUTH
    });
  });

  it("updateSecretsStoreSecret patches without encoding ids", async () => {
    const secret = { value: "v", scopes: ["workers"] };
    safeRequestMock.patch.mockResolvedValue({});
    await client().updateSecretsStoreSecret("s1", "x/y", secret);
    expectOnlyCall(safeRequestMock.patch, `${ACCOUNT}/secrets_store/stores/s1/secrets/x/y`, secret, {
      headers: AUTH
    });
  });

  it("deleteSecretsStoreSecret", async () => {
    safeRequestMock.delete.mockResolvedValue({});
    await client().deleteSecretsStoreSecret("s1", "sec");
    expectOnlyCall(safeRequestMock.delete, `${ACCOUNT}/secrets_store/stores/s1/secrets/sec`, { headers: AUTH });
  });
});

describe("CloudflareClient paginated lists", () => {
  const page = (n: number, resultInfo?: object) => ({
    data: { result: [{ id: `id${n}`, name: `n${n}`, x: n }], ...(resultInfo ? { result_info: resultInfo } : {}) }
  });

  it("listZones walks total_pages", async () => {
    safeRequestMock.get
      .mockResolvedValueOnce(page(1, { total_pages: 3 }))
      .mockResolvedValueOnce(page(2, { total_pages: 3 }))
      .mockResolvedValueOnce(page(3, { total_pages: 3 }));

    await expect(client().listZones()).resolves.toEqual([
      { id: "id1", name: "n1" },
      { id: "id2", name: "n2" },
      { id: "id3", name: "n3" }
    ]);
    expect(safeRequestMock.get.mock.calls).toEqual(
      [1, 2, 3].map((p) => [`${API}/zones`, { headers: AUTH, params: { page: p, per_page: 50 } }])
    );
  });

  it("listSecretsStores derives the page count from total_count when total_pages is absent", async () => {
    safeRequestMock.get
      .mockResolvedValueOnce(page(1, { total_count: 101 }))
      .mockResolvedValueOnce(page(2, { total_count: 101 }))
      .mockResolvedValueOnce(page(3, { total_count: 101 }));

    await expect(client().listSecretsStores()).resolves.toHaveLength(3);
    expect(safeRequestMock.get.mock.calls).toEqual(
      [1, 2, 3].map((p) => [`${ACCOUNT}/secrets_store/stores`, { headers: AUTH, params: { page: p, per_page: 50 } }])
    );
  });

  it("stops after one page when result_info is missing", async () => {
    safeRequestMock.get.mockResolvedValue(page(1));
    await expect(client().listSecretsStores()).resolves.toEqual([{ id: "id1", name: "n1" }]);
    expect(safeRequestMock.get).toHaveBeenCalledTimes(1);
  });

  it("stops at 100 pages", async () => {
    safeRequestMock.get.mockResolvedValue(page(1, { total_pages: 500 }));
    await expect(client().listZones()).resolves.toHaveLength(100);
    expect(safeRequestMock.get).toHaveBeenCalledTimes(100);
    expect(safeRequestMock.get.mock.calls[99][1]).toEqual({ headers: AUTH, params: { page: 100, per_page: 50 } });
  });

  it("listWorkersPreviews encodes the script id", async () => {
    safeRequestMock.get.mockResolvedValue(page(1, { total_pages: 1 }));
    await expect(client().listWorkersPreviews("a b")).resolves.toEqual([{ id: "id1", name: "n1" }]);
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/workers/workers/a%20b/previews`, {
      headers: AUTH,
      params: { page: 1, per_page: 50 }
    });
  });

  it("listWorkersBuildTriggers looks up the Worker's tag, then lists its triggers", async () => {
    safeRequestMock.get
      .mockResolvedValueOnce({
        data: {
          result: [
            { id: "other", tag: "t0" },
            { id: "my-worker", tag: "t1" }
          ]
        }
      })
      .mockResolvedValueOnce({
        data: {
          result: [
            { trigger_uuid: "u1", trigger_name: "Production", branch_includes: ["main"] },
            { trigger_uuid: "u2", trigger_name: "Preview" }
          ]
        }
      });

    await expect(client().listWorkersBuildTriggers("my-worker")).resolves.toEqual([
      { id: "u1", name: "Production", branches: ["main"] },
      { id: "u2", name: "Preview", branches: [] }
    ]);
    expect(safeRequestMock.get.mock.calls).toEqual([
      [`${ACCOUNT}/workers/scripts`, { headers: AUTH, params: { page: 1, per_page: 50 } }],
      [`${ACCOUNT}/builds/workers/t1/triggers`, { headers: AUTH, params: { page: 1, per_page: 50 } }]
    ]);
  });

  it("listWorkersBuildVariables merges every page into one map", async () => {
    requestMock.get
      .mockResolvedValueOnce({
        data: { result: { A: { is_secret: true, value: null } }, result_info: { total_pages: 2 } }
      })
      .mockResolvedValueOnce({
        data: { result: { B: { is_secret: false, value: "b" } }, result_info: { total_pages: 2 } }
      });

    await expect(client().listWorkersBuildVariables("t-1")).resolves.toEqual({
      A: { is_secret: true, value: null },
      B: { is_secret: false, value: "b" }
    });
    expect(requestMock.get.mock.calls).toEqual(
      [1, 2].map((p) => [
        `${ACCOUNT}/builds/triggers/t-1/environment_variables`,
        { headers: AUTH, params: { page: p, per_page: 50 } }
      ])
    );
  });

  it("listSecretsStoreSecrets returns raw entries", async () => {
    safeRequestMock.get.mockResolvedValue(page(1, { total_count: 1 }));
    await expect(client().listSecretsStoreSecrets("s1")).resolves.toEqual([{ id: "id1", name: "n1", x: 1 }]);
    expectOnlyCall(safeRequestMock.get, `${ACCOUNT}/secrets_store/stores/s1/secrets`, {
      headers: AUTH,
      params: { page: 1, per_page: 50 }
    });
  });

  it("listDnsRecords paginates with the filter and encodes the zone id", async () => {
    safeRequestMock.get.mockResolvedValue({ data: { result: [{ id: "r" }], result_info: { total_pages: 1 } } });
    await expect(client().listDnsRecords("z/1", { type: "TXT", name: "a.example.com" })).resolves.toEqual([
      { id: "r" }
    ]);
    expectOnlyCall(safeRequestMock.get, `${API}/zones/z%2F1/dns_records`, {
      headers: AUTH,
      params: { type: "TXT", name: "a.example.com", page: 1, per_page: 50 }
    });
  });
});

describe("CloudflareClient.listR2Buckets", () => {
  type TR2Config = { headers: Record<string, string>; params: Record<string, unknown> };

  it("asks every jurisdiction with its header, follows cursors and skips rejected jurisdictions", async () => {
    const rejection = new Error("jurisdiction not enabled");
    safeRequestMock.get.mockImplementation((_url: string, { headers, params }: TR2Config) => {
      const jurisdiction = headers["cf-r2-jurisdiction"];
      if (jurisdiction === "fedramp") return Promise.reject(rejection);
      if (jurisdiction === "eu") {
        return Promise.resolve({ data: { result: { buckets: [{ name: "eu-1", jurisdiction: "eu" }] } } });
      }
      if (!params.cursor) {
        return Promise.resolve({
          data: { result: { buckets: [{ name: "d-1" }] }, result_info: { cursor: "c1" } }
        });
      }
      return Promise.resolve({ data: { result: { buckets: [{ name: "d-2", jurisdiction: "" }] }, result_info: {} } });
    });

    await expect(client().listR2Buckets()).resolves.toEqual([
      { name: "d-1", jurisdiction: "default" },
      { name: "d-2", jurisdiction: "default" },
      { name: "eu-1", jurisdiction: "eu" }
    ]);

    expect(safeRequestMock.get).toHaveBeenCalledTimes(4);
    expect(safeRequestMock.get.mock.calls).toEqual(
      expect.arrayContaining([
        [
          `${ACCOUNT}/r2/buckets`,
          { headers: { ...AUTH, "cf-r2-jurisdiction": "default" }, params: { per_page: 1000 } }
        ],
        [
          `${ACCOUNT}/r2/buckets`,
          { headers: { ...AUTH, "cf-r2-jurisdiction": "default" }, params: { per_page: 1000, cursor: "c1" } }
        ],
        [`${ACCOUNT}/r2/buckets`, { headers: { ...AUTH, "cf-r2-jurisdiction": "eu" }, params: { per_page: 1000 } }],
        [`${ACCOUNT}/r2/buckets`, { headers: { ...AUTH, "cf-r2-jurisdiction": "fedramp" }, params: { per_page: 1000 } }]
      ])
    );
    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(
      rejection,
      "listCloudflareR2Buckets: skipping unavailable jurisdiction [jurisdiction=fedramp]"
    );
  });

  it("treats a missing result as no buckets", async () => {
    safeRequestMock.get.mockResolvedValue({ data: {} });
    await expect(client().listR2Buckets()).resolves.toEqual([]);
    expect(safeRequestMock.get).toHaveBeenCalledTimes(3);
  });

  it("stops following cursors after 100 pages per jurisdiction", async () => {
    safeRequestMock.get.mockImplementation((_url: string, { headers }: TR2Config) =>
      headers["cf-r2-jurisdiction"] === "default"
        ? Promise.resolve({ data: { result: { buckets: [] }, result_info: { cursor: "again" } } })
        : Promise.reject(new Error("no"))
    );
    await expect(client().listR2Buckets()).resolves.toEqual([]);
    expect(safeRequestMock.get).toHaveBeenCalledTimes(102);
  });
});

describe("CloudflareClient.validateCredentials", () => {
  it("returns the credentials on success", async () => {
    safeRequestMock.get.mockResolvedValue({ data: { result: {} } });
    await expect(client().validateCredentials()).resolves.toEqual({ apiToken: "tok", accountId: "acct" });
    expectOnlyCall(safeRequestMock.get, ACCOUNT, { headers: AUTH });
  });

  it("reports null data with the generic message, because the inner error is caught again", async () => {
    safeRequestMock.get.mockResolvedValue({ data: null });
    const error = await client()
      .validateCredentials()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as Error).message).toBe("Unable to validate connection: verify credentials");
  });

  it("reports an AxiosError with the Cloudflare error message", async () => {
    safeRequestMock.get.mockRejectedValue(axiosError({ errors: [{ message: "Invalid access token" }] }));
    const error = await client()
      .validateCredentials()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as Error).message).toBe("Failed to validate credentials: Invalid access token");
  });

  it("reports any other error with the generic message", async () => {
    safeRequestMock.get.mockRejectedValue(new Error("boom"));
    const error = await client()
      .validateCredentials()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as Error).message).toBe("Unable to validate connection: verify credentials");
  });
});

describe("CloudflareClient request methods", () => {
  it("getPagesProjectEnvVars returns the environment's env vars", async () => {
    requestMock.get.mockResolvedValue({
      data: { result: { deployment_configs: { production: { env_vars: { A: { type: "plain_text", value: "1" } } } } } }
    });
    await expect(client().getPagesProjectEnvVars("proj", "production")).resolves.toEqual({
      A: { type: "plain_text", value: "1" }
    });
    expectOnlyCall(requestMock.get, `${ACCOUNT}/pages/projects/proj`, { headers: AUTH });
  });

  it("updatePagesProjectEnvVars nests env vars under the environment", async () => {
    requestMock.patch.mockResolvedValue({});
    await client().updatePagesProjectEnvVars("proj", "preview", { A: { type: "secret_text", value: "1" }, B: null });
    expectOnlyCall(
      requestMock.patch,
      `${ACCOUNT}/pages/projects/proj`,
      { deployment_configs: { preview: { env_vars: { A: { type: "secret_text", value: "1" }, B: null } } } },
      { headers: AUTH }
    );
  });

  it("listWorkersScriptSecrets", async () => {
    requestMock.get.mockResolvedValue({ data: { result: [{ name: "S", type: "secret_text" }] } });
    await expect(client().listWorkersScriptSecrets("w")).resolves.toEqual({
      result: [{ name: "S", type: "secret_text" }]
    });
    expectOnlyCall(requestMock.get, `${ACCOUNT}/workers/scripts/w/secrets`, { headers: AUTH });
  });

  it("getWorkersScriptSettings", async () => {
    requestMock.get.mockResolvedValue({ data: { result: { bindings: [] } } });
    await expect(client().getWorkersScriptSettings("w")).resolves.toEqual({ result: { bindings: [] } });
    expectOnlyCall(requestMock.get, `${ACCOUNT}/workers/scripts/w/settings`, { headers: AUTH });
  });

  it("updateWorkersScriptSettings sends the settings as a multipart JSON blob with only the auth header", async () => {
    const settings = { bindings: [{ type: "plain_text", name: "A", text: "1" }] };
    requestMock.patch.mockResolvedValue({ data: { success: true } });
    await expect(client().updateWorkersScriptSettings("w", settings)).resolves.toEqual({ success: true });

    expectOnlyCall(requestMock.patch, `${ACCOUNT}/workers/scripts/w/settings`, expect.any(FormData), {
      headers: AUTH_ONLY
    });
    const form = requestMock.patch.mock.calls[0][1] as FormData;
    expect([...form.keys()]).toEqual(["settings"]);
    const blob = form.get("settings") as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("application/json");
    expect(JSON.parse(await blob.text())).toEqual(settings);
  });

  it("bulkUpdateWorkersScriptSecrets", async () => {
    const secrets = { A: { name: "A", text: "1", type: "secret_text" }, B: null };
    requestMock.patch.mockResolvedValue({ data: { success: true } });
    await expect(client().bulkUpdateWorkersScriptSecrets("w", secrets)).resolves.toEqual({ success: true });
    expectOnlyCall(
      requestMock.patch,
      `${ACCOUNT}/workers/scripts/w/secrets-bulk`,
      { secrets },
      { headers: { ...AUTH_ONLY, "Content-Type": "application/json" } }
    );
  });

  it("getWorkersVersion uses the workers timeout", async () => {
    requestMock.get.mockResolvedValue({ data: { result: { id: "v1" } } });
    await expect(client().getWorkersVersion("w", "latest")).resolves.toEqual({ id: "v1" });
    expect(WORKERS_REQUEST_TIMEOUT_MS).toBe(30000);
    expectOnlyCall(requestMock.get, `${ACCOUNT}/workers/workers/w/versions/latest`, {
      headers: AUTH,
      timeout: 30000
    });
  });

  it("updateWorkersLatestVersion sends a merge patch with retries disabled", async () => {
    const patch = { env: { A: null }, annotations: { "workers/message": "m" } };
    requestMock.patch.mockResolvedValue({ data: { success: true, result: { id: "v2" } } });
    await expect(client().updateWorkersLatestVersion("w", patch)).resolves.toEqual({
      success: true,
      result: { id: "v2" }
    });
    expectOnlyCall(requestMock.patch, `${ACCOUNT}/workers/workers/w/versions/latest`, patch, {
      headers: MERGE_PATCH,
      timeout: 30000,
      "axios-retry": { retries: 0 }
    });
  });

  it("getWorkersPreviewLatestDeployment encodes the preview name", async () => {
    requestMock.get.mockResolvedValue({ data: { result: { id: "d1" } } });
    await expect(client().getWorkersPreviewLatestDeployment("w", "pr/1")).resolves.toEqual({ id: "d1" });
    expectOnlyCall(requestMock.get, `${ACCOUNT}/workers/workers/w/previews/pr%2F1/deployments/latest`, {
      headers: AUTH,
      timeout: 30000
    });
  });

  it("updateWorkersPreviewLatestDeployment sends a merge patch with retries disabled", async () => {
    const patch = { env: { A: { type: "plain_text", text: "1" } }, annotations: {} };
    requestMock.patch.mockResolvedValue({ data: { success: true } });
    await expect(client().updateWorkersPreviewLatestDeployment("w", "pr 1", patch)).resolves.toEqual({
      success: true
    });
    expectOnlyCall(requestMock.patch, `${ACCOUNT}/workers/workers/w/previews/pr%201/deployments/latest`, patch, {
      headers: MERGE_PATCH,
      timeout: 30000,
      "axios-retry": { retries: 0 }
    });
  });

  it("listCustomCertificates passes page and per_page", async () => {
    requestMock.get.mockResolvedValue({ data: { result: [], result_info: { total_pages: 1 } } });
    await expect(client().listCustomCertificates("z/1", { page: 2, perPage: 25 })).resolves.toEqual({
      result: [],
      result_info: { total_pages: 1 }
    });
    expectOnlyCall(requestMock.get, `${API}/zones/z%2F1/custom_certificates`, {
      headers: CERT_HEADERS,
      params: { page: 2, per_page: 25 }
    });
  });

  it("createCustomCertificate", async () => {
    const cert = { certificate: "c", private_key: "k", bundle_method: "ubiquitous", type: "sni_custom" };
    requestMock.post.mockResolvedValue({ data: { result: { id: "cert1" } } });
    await expect(client().createCustomCertificate("z1", cert)).resolves.toEqual({ id: "cert1" });
    expectOnlyCall(requestMock.post, `${API}/zones/z1/custom_certificates`, cert, { headers: CERT_HEADERS });
  });

  it("updateCustomCertificate does not encode the certificate id", async () => {
    const cert = { certificate: "c", private_key: "k", bundle_method: "ubiquitous" };
    requestMock.patch.mockResolvedValue({ data: { result: { id: "a/b" } } });
    await expect(client().updateCustomCertificate("z1", "a/b", cert)).resolves.toEqual({ id: "a/b" });
    expectOnlyCall(requestMock.patch, `${API}/zones/z1/custom_certificates/a/b`, cert, { headers: CERT_HEADERS });
  });

  it("deleteCustomCertificate sends only the auth header", async () => {
    requestMock.delete.mockResolvedValue({});
    await client().deleteCustomCertificate("z1", "cert1");
    expectOnlyCall(requestMock.delete, `${API}/zones/z1/custom_certificates/cert1`, { headers: AUTH_ONLY });
  });
});

describe("CloudflareClient DNS record methods", () => {
  const record = { type: "TXT", name: "_acme.example.com", content: "v", ttl: 60, proxied: false };

  it("listDnsRecordsFirstPage reads one page with JSON headers through request", async () => {
    const filter = { type: "TXT", name: "_acme.example.com", content: "v" };
    requestMock.get.mockResolvedValue({ data: { result: [{ id: "r", ...filter }], result_info: { total_pages: 9 } } });
    await expect(client().listDnsRecordsFirstPage("z/1", filter)).resolves.toEqual([{ id: "r", ...filter }]);
    expectOnlyCall(requestMock.get, `${API}/zones/z%2F1/dns_records`, { headers: JSON_AUTH, params: filter });
  });

  it("listDnsRecordsFirstPage returns undefined when there is no data", async () => {
    requestMock.get.mockResolvedValue({ data: undefined });
    await expect(
      client().listDnsRecordsFirstPage("z1", { type: "TXT", name: "n", content: "c" })
    ).resolves.toBeUndefined();
  });

  it("createDnsRecord without config", async () => {
    requestMock.post.mockResolvedValue({});
    await client().createDnsRecord("z/1", record);
    expectOnlyCall(requestMock.post, `${API}/zones/z%2F1/dns_records`, record, { headers: JSON_AUTH });
  });

  it("createDnsRecord spreads signal and timeout", async () => {
    const { signal } = new AbortController();
    requestMock.post.mockResolvedValue({});
    await client().createDnsRecord("z1", record, { signal, timeout: 5000 });
    expectOnlyCall(requestMock.post, `${API}/zones/z1/dns_records`, record, {
      headers: JSON_AUTH,
      signal,
      timeout: 5000
    });
  });

  it("updateDnsRecord encodes the record id", async () => {
    requestMock.put.mockResolvedValue({});
    await client().updateDnsRecord("z1", "r/1", record, { timeout: 1000 });
    expectOnlyCall(requestMock.put, `${API}/zones/z1/dns_records/r%2F1`, record, {
      headers: JSON_AUTH,
      timeout: 1000
    });
  });

  it("deleteDnsRecord encodes the record id and sends no content type", async () => {
    const { signal } = new AbortController();
    requestMock.delete.mockResolvedValue({});
    await client().deleteDnsRecord("z/1", "r/1", { signal });
    expectOnlyCall(requestMock.delete, `${API}/zones/z%2F1/dns_records/r%2F1`, { headers: AUTH, signal });
  });

  it("deleteDnsRecordWithJsonHeaders sends JSON headers and the record id unencoded", async () => {
    requestMock.delete.mockResolvedValue({});
    await client().deleteDnsRecordWithJsonHeaders("z/1", "r/1");
    expectOnlyCall(requestMock.delete, `${API}/zones/z%2F1/dns_records/r/1`, { headers: JSON_AUTH });
  });
});

describe("cloudflareErrorMessage", () => {
  it("prefers the first Cloudflare error message", () => {
    expect(cloudflareErrorMessage(axiosError({ errors: [{ message: "first" }, { message: "second" }] }))).toBe("first");
  });

  it("falls back to the axios message when the body has no errors", () => {
    expect(cloudflareErrorMessage(axiosError({ errors: [] }, "status 500"))).toBe("status 500");
    expect(cloudflareErrorMessage(axiosError(undefined, "network down"))).toBe("network down");
  });

  it("returns Unknown error for an AxiosError without any message", () => {
    expect(cloudflareErrorMessage(axiosError(undefined, ""))).toBe("Unknown error");
  });

  it("uses a plain Error's message", () => {
    expect(cloudflareErrorMessage(new Error("refused private address"))).toBe("refused private address");
    expect(cloudflareErrorMessage(new Error(""))).toBe("Unknown error");
  });

  it("returns Unknown error for non-errors", () => {
    expect(cloudflareErrorMessage("boom")).toBe("Unknown error");
    expect(cloudflareErrorMessage(undefined)).toBe("Unknown error");
  });
});
