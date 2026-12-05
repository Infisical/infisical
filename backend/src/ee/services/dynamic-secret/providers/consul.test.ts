import { AxiosError } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { TDynamicSecrets } from "@app/db/schemas";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { verifyHostInputValidity } from "../dynamic-secret-fns";
import { ConsulProvider } from "./consul";
import { DynamicSecretConsulSchema, DynamicSecretProviderSchema, DynamicSecretProviders } from "./models";

const { mockedCreate, dnsAnswers } = vi.hoisted(() => ({
  mockedCreate: vi.fn(),
  dnsAnswers: new Map<string, string[]>()
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = async (hostname: string, options: object) => {
    const answer = dnsAnswers.get(hostname);
    if (answer) return answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    return actual.lookup(hostname, options as never);
  };
  return { ...actual, lookup, default: { ...actual, lookup } };
});

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return {
    ...actual,
    getConfig: () => ({
      isDevelopmentMode: false,
      isTestMode: false,
      isCloud: true,
      DYNAMIC_SECRET_ALLOW_INTERNAL_IP: false,
      ALLOW_INTERNAL_IP_CONNECTIONS: false
    })
  };
});

vi.mock("axios", async () => {
  const actual = await vi.importActual<typeof import("axios")>("axios");
  // Shared modules build their own axios clients at import time; give them real ones.
  mockedCreate.mockImplementation((config?: Parameters<typeof actual.default.create>[0]) =>
    actual.default.create(config)
  );
  return {
    ...actual,
    default: {
      ...actual.default,
      create: mockedCreate
    }
  };
});

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("../dynamic-secret-fns", () => ({
  verifyHostInputValidity: vi.fn(async ({ host }: { host: string }) => [host])
}));

const mockedVerifyHost = vi.mocked(verifyHostInputValidity);

const MANAGEMENT_TOKEN = "11111111-2222-3333-4444-555555555555";
const URL = "https://consul.example.com:8501";

const inputs = {
  url: URL,
  token: MANAGEMENT_TOKEN,
  policies: ["read"],
  roles: [] as string[],
  serviceIdentities: [] as { serviceName: string; datacenters?: string[] }[],
  nodeIdentities: [] as { nodeName: string; datacenter: string }[],
  local: false
};

type TClient = {
  config: {
    headers: Record<string, string>;
    maxRedirects: number;
    httpsAgent?: unknown;
    baseURL: string;
    proxy?: false;
  };
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

let clients: TClient[];

const installClient = () => {
  const client: TClient = {
    config: { headers: {}, maxRedirects: 0, baseURL: "" },
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn()
  };
  clients.push(client);
  return client;
};

const upstreamError = (status: number, data: unknown, message = `Request failed with status code ${status}`) =>
  new AxiosError(message, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    data,
    statusText: "",
    headers: {},
    config: {} as never
  });

const createArgs = (expireAt: number, overrides?: { usernameTemplate?: string; inputs?: object }) => ({
  inputs: overrides?.inputs ?? inputs,
  expireAt,
  usernameTemplate: overrides?.usernameTemplate,
  identity: { name: "tester" },
  dynamicSecret: { name: "consul-prod", type: "consul" } as TDynamicSecrets,
  metadata: { projectId: "proj-1" }
});

describe("DynamicSecretConsulSchema", () => {
  test("rejects an empty binding set", async () => {
    const result = await DynamicSecretConsulSchema.safeParseAsync({ ...inputs, policies: [] });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("At least one policy"))).toBe(true);
    }
  });

  test("rejects a non-https URL and a URL with a path", async () => {
    await expect(DynamicSecretConsulSchema.parseAsync({ ...inputs, url: "http://consul.example.com" })).rejects.toThrow(
      "Consul URL must use https"
    );
    await expect(DynamicSecretConsulSchema.parseAsync({ ...inputs, url: `${URL}/v1` })).rejects.toThrow(
      "without a path or query"
    );
  });

  test("clears optional settings sent as empty strings", async () => {
    const saved = { ...inputs, namespace: "team-a", partition: "part-a", ca: "-----BEGIN CERTIFICATE-----" };
    // The service merges an edit over the saved inputs, so a cleared field arrives as an empty string.
    const parsed = await DynamicSecretConsulSchema.parseAsync({ ...saved, namespace: "", partition: " ", ca: "" });
    expect(parsed.namespace).toBeUndefined();
    expect(parsed.partition).toBeUndefined();
    expect(parsed.ca).toBeUndefined();
  });

  test("parses through the provider union", async () => {
    await expect(
      DynamicSecretProviderSchema.parseAsync({ type: DynamicSecretProviders.Consul, inputs })
    ).resolves.toMatchObject({ type: "consul", inputs: { policies: ["read"] } });
  });
});

describe("ConsulProvider", () => {
  beforeEach(() => {
    clients = [];
    dnsAnswers.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mockedVerifyHost.mockImplementation(async ({ host }: { host: string }) => [host]);
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      const client = installClient();
      client.config = config;
      return client;
    });
  });

  test("create sends the token body and maps the accessor and secret", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    clients = [];
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      clients.push(client);
      return client;
    });
    client.put.mockResolvedValue({
      data: { AccessorID: "accessor-1", SecretID: "secret-1" }
    });

    const result = await ConsulProvider().create(
      createArgs(1_700_000_000_000 + 3_600_000, {
        usernameTemplate: "{{identity.name}}",
        inputs: {
          ...inputs,
          local: true,
          namespace: "team-a",
          partition: "part-a",
          policies: ["read", "write"],
          roles: ["db"],
          serviceIdentities: [{ serviceName: "web", datacenters: ["dc1"] }, { serviceName: "api" }],
          nodeIdentities: [{ nodeName: "node-1", datacenter: "dc1" }],
          ca: "-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----"
        }
      })
    );

    expect(client.put).toHaveBeenCalledWith("/v1/acl/token", {
      Description: "tester",
      Local: true,
      ExpirationTTL: "3600s",
      Policies: [{ Name: "read" }, { Name: "write" }],
      Roles: [{ Name: "db" }],
      ServiceIdentities: [{ ServiceName: "web", Datacenters: ["dc1"] }, { ServiceName: "api" }],
      NodeIdentities: [{ NodeName: "node-1", Datacenter: "dc1" }],
      Namespace: "team-a",
      Partition: "part-a"
    });
    expect(client.config).toMatchObject({
      baseURL: URL,
      maxRedirects: 0,
      params: { ns: "team-a", partition: "part-a" },
      headers: {
        "X-Consul-Token": MANAGEMENT_TOKEN,
        "X-Consul-Namespace": "team-a",
        "X-Consul-Partition": "part-a"
      }
    });
    expect(client.config.httpsAgent).toBeDefined();
    expect(result).toEqual({
      entityId: "accessor-1",
      data: { CONSUL_ACCESSOR_ID: "accessor-1", CONSUL_TOKEN: "secret-1" }
    });
    vi.mocked(Date.now).mockRestore();
  });

  test("create omits empty binding lists", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.put.mockResolvedValue({ data: { AccessorID: "accessor-1", SecretID: "secret-1" } });

    await ConsulProvider().create(createArgs(1_700_000_000_000 + 60_000));

    expect(client.put.mock.calls[0][1]).toEqual({
      Description: expect.any(String) as string,
      Local: false,
      ExpirationTTL: "60s",
      Policies: [{ Name: "read" }]
    });
    expect(client.config.httpsAgent).toBeUndefined();
    expect(client.config.headers["X-Consul-Namespace"]).toBeUndefined();
    vi.mocked(Date.now).mockRestore();
  });

  test("create rejects a lease TTL under one minute before calling Consul", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    const error = await ConsulProvider()
      .create(createArgs(1_700_000_000_000 + 30_000))
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).toContain("at least 1 minute");
    expect(mockedCreate).not.toHaveBeenCalled();
    vi.mocked(Date.now).mockRestore();
  });

  test("create rounds a one-minute lease that lost time before create up to Consul's minimum", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const client = installClient();
    mockedCreate.mockImplementation(() => client);
    client.put.mockResolvedValue({ data: { AccessorID: "accessor-1", SecretID: "secret-1" } });

    await ConsulProvider().create(createArgs(1_700_000_000_000 + 57_400));

    expect((client.put.mock.calls[0][1] as { ExpirationTTL: string }).ExpirationTTL).toBe("60s");
    vi.mocked(Date.now).mockRestore();
  });

  test("create logs the accessor ID when cleanup of an incomplete token fails", async () => {
    const client = installClient();
    mockedCreate.mockImplementation(() => client);
    client.put.mockResolvedValue({ data: { AccessorID: "accessor-incomplete" } });
    client.delete.mockRejectedValueOnce(upstreamError(500, "boom"));

    await expect(ConsulProvider().create(createArgs(Date.now() + 3_600_000))).rejects.toThrow(BadRequestError);

    expect(client.delete).toHaveBeenCalledWith("/v1/acl/token/accessor-incomplete");
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(expect.stringContaining("accessor-incomplete"));
  });

  test("validateConnection reads the management token", async () => {
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.get.mockResolvedValue({ data: { AccessorID: "self" } });

    await expect(ConsulProvider().validateConnection(inputs, { projectId: "proj-1" })).resolves.toBe(true);
    expect(client.get).toHaveBeenCalledWith("/v1/acl/token/self");
    expect(client.config.headers["X-Consul-Token"]).toBe(MANAGEMENT_TOKEN);
    expect(mockedVerifyHost).toHaveBeenCalledWith({ host: "consul.example.com", isDynamicSecret: true });
  });

  test("validation rejects a blocked host", async () => {
    mockedVerifyHost.mockRejectedValueOnce(
      new BadRequestError({ message: "Private IP addresses (127.0.0.1) are not allowed." })
    );

    await expect(
      ConsulProvider().validateProviderInputs({ ...inputs, url: "https://127.0.0.1:8501" }, { projectId: "proj-1" })
    ).rejects.toThrow("Private IP addresses (127.0.0.1) are not allowed.");
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  test("revoke deletes the accessor and treats not-found as already revoked", async () => {
    const client = installClient();
    mockedCreate.mockImplementation(() => client);
    client.delete.mockResolvedValue({});

    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });
    expect(client.delete).toHaveBeenCalledWith("/v1/acl/token/accessor-1");

    client.delete.mockRejectedValueOnce(upstreamError(404, "ACL not found"));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    client.delete.mockRejectedValueOnce(upstreamError(403, { Message: "ACL not found" }));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    client.delete.mockRejectedValueOnce(upstreamError(403, { Errors: [{ Message: "ACL not found" }] }));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    client.delete.mockRejectedValueOnce(upstreamError(403, "acl not found"));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    client.delete.mockRejectedValueOnce(upstreamError(500, { Message: "ACL not found" }));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).rejects.toThrow(
      BadRequestError
    );
  });

  test("uses a custom TLS agent when certificate checks are disabled", async () => {
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.get.mockResolvedValue({ data: { AccessorID: "self" } });

    await ConsulProvider().validateConnection({ ...inputs, sslRejectUnauthorized: false }, { projectId: "proj-1" });

    const agent = client.config.httpsAgent as { options: { rejectUnauthorized: boolean; ca?: unknown } };
    expect(client.config.maxRedirects).toBe(0);
    expect(agent.options.rejectUnauthorized).toBe(false);
    expect(agent.options.ca).toBeUndefined();
  });

  test("redacts an alphanumeric management token", async () => {
    const client = installClient();
    mockedCreate.mockImplementation(() => client);
    const token = "mgmtTokenValue123";
    client.get.mockRejectedValueOnce(upstreamError(401, `denied ${token} at ${URL}`));

    const error = await ConsulProvider()
      .validateConnection({ ...inputs, token }, { projectId: "proj-1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).message).not.toContain(URL);
    expect((error as Error).message).toContain("[REDACTED]");
  });

  test("keeps the management token and generated secret out of thrown messages", async () => {
    const client = installClient();
    mockedCreate.mockImplementation(() => client);
    const secretId = "99999999-8888-7777-6666-555555555555";
    client.put.mockRejectedValueOnce(
      upstreamError(500, {
        Message: `boom ${MANAGEMENT_TOKEN} at ${URL}`,
        SecretID: secretId
      })
    );

    const error = await ConsulProvider()
      .create(createArgs(Date.now() + 60_000))
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    const { message } = error as Error;
    expect(message).toContain("Failed to create lease from provider");
    expect(message).not.toContain(MANAGEMENT_TOKEN);
    expect(message).not.toContain(URL);
    expect(message).not.toContain(secretId);

    client.delete.mockRejectedValueOnce(
      upstreamError(403, `Permission denied for ${MANAGEMENT_TOKEN} at ${URL}/v1/acl/token/accessor-1`)
    );
    const revokeError = await ConsulProvider()
      .revoke(inputs, "accessor-1", { projectId: "proj-1" })
      .catch((err: unknown) => err);
    expect((revokeError as Error).message).not.toContain(MANAGEMENT_TOKEN);
    expect((revokeError as Error).message).not.toContain(URL);
    expect((revokeError as Error).message).toContain("Permission denied");
    expect((revokeError as Error).message).toContain("accessor-1");
  });

  test("pins every request to the addresses the host check approved", async () => {
    mockedVerifyHost.mockImplementation(async () => ["203.0.113.10", "2001:db8::10"]);
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.get.mockResolvedValue({ data: { AccessorID: "self" } });

    await ConsulProvider().validateConnection(inputs, { projectId: "proj-1" });

    expect(client.config.baseURL).toBe(URL);
    expect(client.config.proxy).toBe(false);
    const agent = client.config.httpsAgent as {
      options: { rejectUnauthorized: boolean; lookup: (...args: unknown[]) => void };
    };
    expect(agent.options.rejectUnauthorized).toBe(true);

    const lookupAll = (hostname: string, options: object) =>
      new Promise<unknown>((resolve, reject) => {
        agent.options.lookup(hostname, options, (err: Error | null, result: unknown) =>
          err ? reject(err) : resolve(result)
        );
      });
    await expect(lookupAll("consul.example.com", { all: true })).resolves.toEqual([
      { address: "203.0.113.10", family: 4 },
      { address: "2001:db8::10", family: 6 }
    ]);
    // A different name, or a later DNS answer, still gets only the checked addresses.
    await expect(lookupAll("internal.example.com", { all: true })).resolves.toEqual([
      { address: "203.0.113.10", family: 4 },
      { address: "2001:db8::10", family: 6 }
    ]);
    await expect(lookupAll("consul.example.com", { family: 6, all: true })).resolves.toEqual([
      { address: "2001:db8::10", family: 6 }
    ]);
  });

  test("checks the host again on create and revoke", async () => {
    mockedVerifyHost.mockImplementation(async () => ["203.0.113.10"]);
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.put.mockResolvedValue({ data: { AccessorID: "accessor-1", SecretID: "secret-1" } });
    client.delete.mockResolvedValue({});

    await ConsulProvider().create(createArgs(Date.now() + 3_600_000));
    await ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" });

    expect(mockedVerifyHost).toHaveBeenCalledTimes(2);
    expect(mockedCreate).toHaveBeenCalledTimes(2);
    expect(client.config.proxy).toBe(false);
    expect(client.config.httpsAgent).toBeDefined();
  });

  test("rejects a host name that resolves to a private address", async () => {
    const actual = await vi.importActual<typeof import("../dynamic-secret-fns")>("../dynamic-secret-fns");
    mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);
    dnsAnswers.set("consul.example.com", ["10.0.0.5"]);

    await expect(ConsulProvider().validateConnection(inputs, { projectId: "proj-1" })).rejects.toThrow(
      "Private IP addresses (consul.example.com) are not allowed."
    );
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).rejects.toThrow(
      "Private IP addresses"
    );
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  test("connects a public host name to its checked address", async () => {
    const actual = await vi.importActual<typeof import("../dynamic-secret-fns")>("../dynamic-secret-fns");
    mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);
    dnsAnswers.set("consul.example.com", ["93.184.216.34"]);
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.get.mockResolvedValue({ data: { AccessorID: "self" } });

    await expect(ConsulProvider().validateConnection(inputs, { projectId: "proj-1" })).resolves.toBe(true);
    const agent = client.config.httpsAgent as { options: { lookup: (...args: unknown[]) => void } };
    const address = await new Promise<unknown>((resolve) => {
      agent.options.lookup("consul.example.com", {}, (_err: unknown, value: unknown) => resolve(value));
    });
    expect(address).toBe("93.184.216.34");
  });

  test("caps the upstream body in error messages", async () => {
    const client = installClient();
    mockedCreate.mockImplementation(() => client);
    client.get.mockRejectedValueOnce(upstreamError(500, `${"x".repeat(5000)} ${MANAGEMENT_TOKEN}`));

    const error = await ConsulProvider()
      .validateConnection(inputs, { projectId: "proj-1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message.length).toBeLessThan(600);
    expect((error as Error).message).not.toContain(MANAGEMENT_TOKEN);
  });

  test("renew leaves the token unchanged and does not call Consul", async () => {
    await expect(
      ConsulProvider().renew(inputs, "accessor-1", Date.now() + 60_000, { projectId: "proj-1" })
    ).resolves.toEqual({ entityId: "accessor-1" });
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  test("checks an IPv6 literal host without its brackets", async () => {
    const actual = await vi.importActual<typeof import("../dynamic-secret-fns")>("../dynamic-secret-fns");
    mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);
    const client = installClient();
    mockedCreate.mockImplementation((config: TClient["config"]) => {
      client.config = config;
      return client;
    });
    client.get.mockResolvedValue({ data: { AccessorID: "self" } });

    const ipv6Inputs = { ...inputs, url: "https://[2606:4700:4700::1111]:8501" };
    await expect(ConsulProvider().validateProviderInputs(ipv6Inputs, { projectId: "proj-1" })).resolves.toMatchObject({
      url: ipv6Inputs.url
    });
    await expect(ConsulProvider().validateConnection(ipv6Inputs, { projectId: "proj-1" })).resolves.toBe(true);
    expect(mockedVerifyHost).toHaveBeenCalledWith(expect.objectContaining({ host: "2606:4700:4700::1111" }));
    expect(client.config.baseURL).toBe(ipv6Inputs.url);
    const agent = client.config.httpsAgent as { options: { lookup: (...args: unknown[]) => void } };
    const address = await new Promise<unknown>((resolve) => {
      agent.options.lookup("2606:4700:4700::1111", {}, (_err: unknown, value: unknown) => resolve(value));
    });
    expect(address).toBe("2606:4700:4700::1111");
  });

  test("rejects a private IPv6 literal host", async () => {
    const actual = await vi.importActual<typeof import("../dynamic-secret-fns")>("../dynamic-secret-fns");
    mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);

    await expect(
      ConsulProvider().validateProviderInputs({ ...inputs, url: "https://[fd00::10]:8501" }, { projectId: "proj-1" })
    ).rejects.toThrow("Private IP addresses");
  });

  describe("target changes while leases are active", () => {
    const saved = { ...inputs, namespace: "team-a", partition: "part-a" };
    const withLeases = { projectId: "proj-1", previousInputs: saved, hasActiveLeases: true };

    test.each([
      ["Consul URL", { url: "https://other-consul.example.com:8501" }],
      ["namespace", { namespace: "team-b" }],
      ["namespace", { namespace: "" }],
      ["admin partition", { partition: "part-b" }],
      ["admin partition", { partition: undefined }]
    ])("refuses a change to the %s", async (label, change) => {
      await expect(ConsulProvider().validateProviderInputs({ ...saved, ...change }, withLeases)).rejects.toThrow(
        `The ${label} can't be changed while this dynamic secret has active leases`
      );
    });

    test("allows the same cluster written differently and other edits", async () => {
      await expect(
        ConsulProvider().validateProviderInputs(
          {
            ...saved,
            url: "https://CONSUL.example.com:8501/",
            token: "new-management-token",
            policies: ["write"],
            namespace: " team-a "
          },
          withLeases
        )
      ).resolves.toMatchObject({ url: "https://CONSUL.example.com:8501/", policies: ["write"] });
    });

    test("allows a target change once no lease is active", async () => {
      await expect(
        ConsulProvider().validateProviderInputs(
          { ...saved, url: "https://other-consul.example.com:8501", namespace: "" },
          { ...withLeases, hasActiveLeases: false }
        )
      ).resolves.toMatchObject({ url: "https://other-consul.example.com:8501", namespace: undefined });
    });
  });
});
