import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { TDynamicSecrets } from "@app/db/schemas";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { ConsulProvider } from "./consul";
import { DynamicSecretConsulSchema, DynamicSecretProviderSchema, DynamicSecretProviders } from "./models";

const { appConfig, dnsAnswers } = vi.hoisted(() => ({
  appConfig: {
    isDevelopmentMode: false,
    isTestMode: false,
    isCloud: true,
    DYNAMIC_SECRET_ALLOW_INTERNAL_IP: false,
    ALLOW_INTERNAL_IP_CONNECTIONS: false
  },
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
  return { ...actual, getConfig: () => appConfig };
});

vi.mock("@app/lib/validator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/validator")>();
  return {
    buildUrlForValidatedHost: actual.buildUrlForValidatedHost,
    safeRequest: { get: vi.fn(), put: vi.fn(), delete: vi.fn() }
  };
});

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: vi.fn(async ({ host }: { host: string }) => [host])
}));

const mockedVerifyHost = vi.mocked(verifyHostInputValidity);
const mockedGet = vi.mocked(safeRequest.get);
const mockedPut = vi.mocked(safeRequest.put);
const mockedDelete = vi.mocked(safeRequest.delete);

const MANAGEMENT_TOKEN = "11111111-2222-3333-4444-555555555555";
const URL = "https://consul.example.com:8501";
const MAX_RESPONSE_BYTES = 1024 * 1024;

const inputs = {
  url: URL,
  token: MANAGEMENT_TOKEN,
  policies: ["read"],
  roles: [] as string[],
  serviceIdentities: [] as { serviceName: string; datacenters?: string[] }[],
  nodeIdentities: [] as { nodeName: string; datacenter: string }[],
  local: false
};

type TRequestOptions = Record<string, unknown> & { headers: Record<string, string> };

const response = (data: unknown) => ({ data }) as AxiosResponse;

const optionsOf = (mock: { mock: { calls: unknown[][] } }, index = 0, position = 1) =>
  mock.mock.calls[index][position] as TRequestOptions;

// Every Consul request goes through safeRequest with the TLS settings and the response size cap.
const expectRequestOptions = (
  options: TRequestOptions,
  expected: { ca?: string; rejectUnauthorized?: boolean; allowPrivateIps?: boolean } = {}
) => {
  expect(options).toMatchObject({
    timeout: 30_000,
    maxContentLength: MAX_RESPONSE_BYTES,
    maxBodyLength: MAX_RESPONSE_BYTES,
    rejectUnauthorized: expected.rejectUnauthorized ?? true,
    allowPrivateIps: expected.allowPrivateIps ?? false,
    headers: { "X-Consul-Token": MANAGEMENT_TOKEN }
  });
  expect(options.ca).toBe(expected.ca);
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
    dnsAnswers.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    appConfig.DYNAMIC_SECRET_ALLOW_INTERNAL_IP = false;
    appConfig.ALLOW_INTERNAL_IP_CONNECTIONS = false;
    mockedVerifyHost.mockImplementation(async ({ host }: { host: string }) => [host]);
    mockedGet.mockResolvedValue(response({ AccessorID: "self" }));
    mockedPut.mockResolvedValue(response({ AccessorID: "accessor-1", SecretID: "secret-1" }));
    mockedDelete.mockResolvedValue(response({}));
  });

  test("create sends the token body and maps the accessor and secret", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const ca = "-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----";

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
          ca
        }
      })
    );

    expect(mockedPut).toHaveBeenCalledTimes(1);
    const [url, body, options] = mockedPut.mock.calls[0];
    expect(url).toBe(`${URL}/v1/acl/token`);
    expect(body).toEqual({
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
    expectRequestOptions(options as TRequestOptions, { ca });
    expect(options).toMatchObject({
      params: { ns: "team-a", partition: "part-a" },
      headers: {
        "X-Consul-Token": MANAGEMENT_TOKEN,
        "X-Consul-Namespace": "team-a",
        "X-Consul-Partition": "part-a"
      },
      // A retried create could mint a token whose response never arrives.
      "axios-retry": { retries: 0 }
    });
    expect(result).toEqual({
      entityId: "accessor-1",
      data: { CONSUL_ACCESSOR_ID: "accessor-1", CONSUL_TOKEN: "secret-1" }
    });
    vi.mocked(Date.now).mockRestore();
  });

  test("create omits empty binding lists", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    await ConsulProvider().create(createArgs(1_700_000_000_000 + 60_000));

    expect(mockedPut.mock.calls[0][1]).toEqual({
      Description: expect.any(String) as string,
      Local: false,
      ExpirationTTL: "60s",
      Policies: [{ Name: "read" }]
    });
    const options = optionsOf(mockedPut, 0, 2);
    expectRequestOptions(options);
    expect(options.headers["X-Consul-Namespace"]).toBeUndefined();
    expect(options.params).toBeUndefined();
    vi.mocked(Date.now).mockRestore();
  });

  test("create rejects a lease TTL under one minute before calling Consul", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    const error = await ConsulProvider()
      .create(createArgs(1_700_000_000_000 + 30_000))
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).toContain("at least 1 minute");
    expect(mockedPut).not.toHaveBeenCalled();
    vi.mocked(Date.now).mockRestore();
  });

  test("create rounds a one-minute lease that lost time before create up to Consul's minimum", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    await ConsulProvider().create(createArgs(1_700_000_000_000 + 57_400));

    expect((mockedPut.mock.calls[0][1] as { ExpirationTTL: string }).ExpirationTTL).toBe("60s");
    vi.mocked(Date.now).mockRestore();
  });

  test("create deletes an incomplete token and logs the accessor ID when that cleanup fails", async () => {
    mockedPut.mockResolvedValueOnce(response({ AccessorID: "accessor-incomplete" }));
    mockedDelete.mockRejectedValueOnce(upstreamError(500, "boom"));

    await expect(
      ConsulProvider().create(
        createArgs(Date.now() + 3_600_000, { inputs: { ...inputs, sslRejectUnauthorized: false } })
      )
    ).rejects.toThrow(BadRequestError);

    expect(mockedDelete).toHaveBeenCalledWith(`${URL}/v1/acl/token/accessor-incomplete`, expect.anything());
    expectRequestOptions(optionsOf(mockedDelete), { rejectUnauthorized: false });
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(expect.stringContaining("accessor-incomplete"));
  });

  test("validateConnection reads the management token", async () => {
    await expect(ConsulProvider().validateConnection(inputs, { projectId: "proj-1" })).resolves.toBe(true);

    expect(mockedGet).toHaveBeenCalledWith(`${URL}/v1/acl/token/self`, expect.anything());
    expectRequestOptions(optionsOf(mockedGet));
    expect(mockedVerifyHost).toHaveBeenCalledWith({ host: "consul.example.com", isDynamicSecret: true });
  });

  test("a trailing slash on the URL does not double the path", async () => {
    await ConsulProvider().validateConnection({ ...inputs, url: `${URL}/` }, { projectId: "proj-1" });

    expect(mockedGet.mock.calls[0][0]).toBe(`${URL}/v1/acl/token/self`);
  });

  test("validation rejects a blocked host", async () => {
    mockedVerifyHost.mockRejectedValueOnce(
      new BadRequestError({ message: "Private IP addresses (127.0.0.1) are not allowed." })
    );

    await expect(
      ConsulProvider().validateProviderInputs({ ...inputs, url: "https://127.0.0.1:8501" }, { projectId: "proj-1" })
    ).rejects.toThrow("Private IP addresses (127.0.0.1) are not allowed.");
    expect(mockedGet).not.toHaveBeenCalled();
  });

  test("revoke deletes the accessor and treats not-found as already revoked", async () => {
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });
    expect(mockedDelete).toHaveBeenCalledWith(`${URL}/v1/acl/token/accessor-1`, expect.anything());
    expectRequestOptions(optionsOf(mockedDelete));

    mockedDelete.mockRejectedValueOnce(upstreamError(404, "ACL not found"));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    mockedDelete.mockRejectedValueOnce(upstreamError(403, { Message: "ACL not found" }));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    mockedDelete.mockRejectedValueOnce(upstreamError(403, { Errors: [{ Message: "ACL not found" }] }));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    mockedDelete.mockRejectedValueOnce(upstreamError(403, "acl not found"));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).resolves.toEqual({
      entityId: "accessor-1"
    });

    mockedDelete.mockRejectedValueOnce(upstreamError(500, { Message: "ACL not found" }));
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).rejects.toThrow(
      BadRequestError
    );
  });

  test("passes the certificate settings to every request", async () => {
    const ca = "-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----";
    const tlsInputs = { ...inputs, ca, sslRejectUnauthorized: false };

    await ConsulProvider().validateConnection(tlsInputs, { projectId: "proj-1" });
    await ConsulProvider().create(createArgs(Date.now() + 3_600_000, { inputs: tlsInputs }));
    await ConsulProvider().revoke(tlsInputs, "accessor-1", { projectId: "proj-1" });

    expectRequestOptions(optionsOf(mockedGet), { ca, rejectUnauthorized: false });
    expectRequestOptions(optionsOf(mockedPut, 0, 2), { ca, rejectUnauthorized: false });
    expectRequestOptions(optionsOf(mockedDelete), { ca, rejectUnauthorized: false });
  });

  test("allows private addresses in safeRequest only when DYNAMIC_SECRET_ALLOW_INTERNAL_IP is on", async () => {
    // ALLOW_INTERNAL_IP_CONNECTIONS alone is read by safeRequest itself, which still pins the connection.
    appConfig.ALLOW_INTERNAL_IP_CONNECTIONS = true;
    await ConsulProvider().validateConnection(inputs, { projectId: "proj-1" });
    expectRequestOptions(optionsOf(mockedGet), { allowPrivateIps: false });

    appConfig.ALLOW_INTERNAL_IP_CONNECTIONS = false;
    appConfig.DYNAMIC_SECRET_ALLOW_INTERNAL_IP = true;
    mockedPut.mockResolvedValueOnce(response({ AccessorID: "accessor-incomplete" }));
    await ConsulProvider().validateConnection(inputs, { projectId: "proj-1" });
    await expect(ConsulProvider().create(createArgs(Date.now() + 3_600_000))).rejects.toThrow(BadRequestError);
    await ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" });

    expectRequestOptions(optionsOf(mockedGet, 1), { allowPrivateIps: true });
    expectRequestOptions(optionsOf(mockedPut, 0, 2), { allowPrivateIps: true });
    // The cleanup delete after the incomplete create, then the revoke.
    expect(mockedDelete).toHaveBeenCalledTimes(2);
    expectRequestOptions(optionsOf(mockedDelete, 0), { allowPrivateIps: true });
    expectRequestOptions(optionsOf(mockedDelete, 1), { allowPrivateIps: true });
  });

  describe("requests go to the addresses the host check approved", () => {
    const useRealHostCheck = async () => {
      const actual = await vi.importActual<typeof import("@app/lib/validator/validate-host")>(
        "@app/lib/validator/validate-host"
      );
      mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);
      return actual;
    };

    const expectPinned = (url: unknown, options: TRequestOptions, address: string, path: string) => {
      expect(url).toBe(`https://${address}:8501${path}`);
      expect(options.servername).toBe("consul.example.com");
      expect(options.headers.Host).toBe("consul.example.com:8501");
    };

    test("pins every request to the checked IP when DYNAMIC_SECRET_ALLOW_INTERNAL_IP is on", async () => {
      await useRealHostCheck();
      appConfig.DYNAMIC_SECRET_ALLOW_INTERNAL_IP = true;
      dnsAnswers.set("consul.example.com", ["10.0.0.5"]);

      await ConsulProvider().validateConnection(inputs, { projectId: "proj-1" });
      await ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" });

      expectPinned(mockedGet.mock.calls[0][0], optionsOf(mockedGet), "10.0.0.5", "/v1/acl/token/self");
      expectRequestOptions(optionsOf(mockedGet), { allowPrivateIps: true });
      expectPinned(mockedDelete.mock.calls[0][0], optionsOf(mockedDelete), "10.0.0.5", "/v1/acl/token/accessor-1");
      expectRequestOptions(optionsOf(mockedDelete), { allowPrivateIps: true });
    });

    test("a second DNS answer cannot change the target within an operation", async () => {
      const actual = await useRealHostCheck();
      appConfig.DYNAMIC_SECRET_ALLOW_INTERNAL_IP = true;
      dnsAnswers.set("consul.example.com", ["10.0.0.5"]);
      // Answer differently as soon as the check has run, as a rebinding DNS server would.
      mockedVerifyHost.mockImplementation(async (args) => {
        const checked = await actual.verifyHostInputValidity(args);
        dnsAnswers.set("consul.example.com", ["127.0.0.1"]);
        return checked;
      });
      mockedPut.mockResolvedValueOnce(response({ AccessorID: "accessor-incomplete" }));

      await expect(ConsulProvider().create(createArgs(Date.now() + 3_600_000))).rejects.toThrow(BadRequestError);

      expect(mockedVerifyHost).toHaveBeenCalledTimes(1);
      expectPinned(mockedPut.mock.calls[0][0], optionsOf(mockedPut, 0, 2), "10.0.0.5", "/v1/acl/token");
      // The cleanup delete reuses the address checked for this operation.
      expectPinned(
        mockedDelete.mock.calls[0][0],
        optionsOf(mockedDelete),
        "10.0.0.5",
        "/v1/acl/token/accessor-incomplete"
      );
    });

    test("brackets a checked IPv6 address in the request URL", async () => {
      await useRealHostCheck();
      appConfig.DYNAMIC_SECRET_ALLOW_INTERNAL_IP = true;
      dnsAnswers.set("consul.example.com", ["fd00::10"]);

      await ConsulProvider().validateConnection(inputs, { projectId: "proj-1" });

      expectPinned(mockedGet.mock.calls[0][0], optionsOf(mockedGet), "[fd00::10]", "/v1/acl/token/self");
    });

    test("pins to the checked public IP and lets safeRequest check it again by default", async () => {
      await useRealHostCheck();
      dnsAnswers.set("consul.example.com", ["93.184.216.34"]);

      await ConsulProvider().validateConnection(inputs, { projectId: "proj-1" });

      expectPinned(mockedGet.mock.calls[0][0], optionsOf(mockedGet), "93.184.216.34", "/v1/acl/token/self");
      expectRequestOptions(optionsOf(mockedGet), { allowPrivateIps: false });
    });
  });

  test("reports a private address that safeRequest refuses", async () => {
    mockedGet.mockRejectedValueOnce(new BadRequestError({ message: "Local IPs not allowed as URL" }));

    await expect(ConsulProvider().validateConnection(inputs, { projectId: "proj-1" })).rejects.toThrow(
      "Failed to connect with provider: Local IPs not allowed as URL"
    );
  });

  test("redacts an alphanumeric management token", async () => {
    const token = "mgmtTokenValue123";
    mockedGet.mockRejectedValueOnce(upstreamError(401, `denied ${token} at ${URL}`));

    const error = await ConsulProvider()
      .validateConnection({ ...inputs, token }, { projectId: "proj-1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).message).not.toContain(URL);
    expect((error as Error).message).toContain("[REDACTED]");
  });

  test("keeps the management token and generated secret out of thrown messages", async () => {
    const secretId = "99999999-8888-7777-6666-555555555555";
    mockedPut.mockRejectedValueOnce(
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

    mockedDelete.mockRejectedValueOnce(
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

  test("checks the host again on create and revoke", async () => {
    await ConsulProvider().create(createArgs(Date.now() + 3_600_000));
    await ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" });

    expect(mockedVerifyHost).toHaveBeenCalledTimes(2);
    expect(mockedPut).toHaveBeenCalledTimes(1);
    expect(mockedDelete).toHaveBeenCalledTimes(1);
  });

  test("rejects a host name that resolves to a private address", async () => {
    const actual = await vi.importActual<typeof import("@app/lib/validator/validate-host")>(
      "@app/lib/validator/validate-host"
    );
    mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);
    dnsAnswers.set("consul.example.com", ["10.0.0.5"]);

    await expect(ConsulProvider().validateConnection(inputs, { projectId: "proj-1" })).rejects.toThrow(
      "Private IP addresses (consul.example.com) are not allowed."
    );
    await expect(ConsulProvider().revoke(inputs, "accessor-1", { projectId: "proj-1" })).rejects.toThrow(
      "Private IP addresses"
    );
    expect(mockedGet).not.toHaveBeenCalled();
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  test("caps the upstream body in error messages", async () => {
    mockedGet.mockRejectedValueOnce(upstreamError(500, `${"x".repeat(5000)} ${MANAGEMENT_TOKEN}`));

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
    expect(mockedGet).not.toHaveBeenCalled();
    expect(mockedPut).not.toHaveBeenCalled();
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  test("checks an IPv6 literal host without its brackets", async () => {
    const actual = await vi.importActual<typeof import("@app/lib/validator/validate-host")>(
      "@app/lib/validator/validate-host"
    );
    mockedVerifyHost.mockImplementation(actual.verifyHostInputValidity);

    const ipv6Inputs = { ...inputs, url: "https://[2606:4700:4700::1111]:8501" };
    await expect(ConsulProvider().validateProviderInputs(ipv6Inputs, { projectId: "proj-1" })).resolves.toMatchObject({
      url: ipv6Inputs.url
    });
    await expect(ConsulProvider().validateConnection(ipv6Inputs, { projectId: "proj-1" })).resolves.toBe(true);
    expect(mockedVerifyHost).toHaveBeenCalledWith(expect.objectContaining({ host: "2606:4700:4700::1111" }));
    expect(mockedGet.mock.calls[0][0]).toBe(`${ipv6Inputs.url}/v1/acl/token/self`);
  });

  test("rejects a private IPv6 literal host", async () => {
    const actual = await vi.importActual<typeof import("@app/lib/validator/validate-host")>(
      "@app/lib/validator/validate-host"
    );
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
