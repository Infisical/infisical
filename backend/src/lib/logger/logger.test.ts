import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";

import { AxiosError } from "axios";
import type { FastifyRequest } from "fastify";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createRequestClient } from "../config/request";
import { loggerRedactPaths, processBindings, serializeRequest, severityMixin } from "./logger";

const BEARER_TOKEN = "eyJhbGciOiJSUzI1NiJ9.bearer-secret-payload.bearer-secret-signature";
const SIGNED_QUERY = "AccessKeyId=ak-secret-value&Signature=signature-secret-value";
const REDACTED = "[Redacted]";

const valueAt = (obj: unknown, path: string) =>
  path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], obj);

// From Node 26, ClientRequest.path is a prototype getter, so the serializer never emits it; older
// Node versions emit it as an own property, which the redact paths must cover.
const expectRedactedOrAbsent = (value: unknown) => expect([REDACTED, undefined]).toContain(value);

const createTestLogger = () => {
  const lines: string[] = [];
  const testLogger = pino({ redact: loggerRedactPaths }, { write: (line: string) => lines.push(line) });
  return {
    testLogger,
    lastLine: () => ({ raw: lines[lines.length - 1], parsed: JSON.parse(lines[lines.length - 1]) as unknown })
  };
};

describe("logger redaction of outgoing request internals", () => {
  let server: Server;
  let axiosError: AxiosError;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind: "Status", reason: "Unauthorized" }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;

    axiosError = await createRequestClient({}, { retries: 0 })
      .get(`http://127.0.0.1:${port}/apis/review?${SIGNED_QUERY}`, {
        headers: { Authorization: `Bearer ${BEARER_TOKEN}` }
      })
      .then(
        () => {
          throw new Error("expected the request to fail");
        },
        (err: AxiosError) => err
      );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("gives the tests a real axios error that carries the raw header and signed path", () => {
    expect(valueAt(axiosError, "request._header")).toContain(`Bearer ${BEARER_TOKEN}`);
    expect(valueAt(axiosError, "request.path")).toContain(SIGNED_QUERY);
  });

  it("redacts the error logged directly (err.request and err.response.request)", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.error(axiosError, "request failed");
    const { raw, parsed } = lastLine();

    expect(raw).not.toContain(BEARER_TOKEN);
    expect(raw).not.toContain("signature-secret-value");
    expect(valueAt(parsed, "err.request._header")).toBe(REDACTED);
    expectRedactedOrAbsent(valueAt(parsed, "err.request.path"));
    expect(valueAt(parsed, "err.response.request._header")).toBe(REDACTED);
    expectRedactedOrAbsent(valueAt(parsed, "err.response.request.path"));
    expect(valueAt(parsed, "err.code")).toBe("ERR_BAD_REQUEST");
    expect(valueAt(parsed, "err.response.status")).toBe(401);
    expect(valueAt(parsed, "err.request.method")).toBe("GET");
    expect(valueAt(parsed, "err.request.host")).toBe("127.0.0.1");
  });

  it("redacts the response nested under a key", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.error({ response: axiosError.response }, "request failed");
    const { raw, parsed } = lastLine();

    expect(raw).not.toContain(BEARER_TOKEN);
    expect(raw).not.toContain("signature-secret-value");
    expect(valueAt(parsed, "response.request._header")).toBe(REDACTED);
    expectRedactedOrAbsent(valueAt(parsed, "response.request.path"));
    expect(valueAt(parsed, "response.status")).toBe(401);
    expect(valueAt(parsed, "response.data")).toEqual({ kind: "Status", reason: "Unauthorized" });
  });

  it("redacts the response logged as the root object", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.error(axiosError.response, "request failed");
    const { raw, parsed } = lastLine();

    expect(raw).not.toContain(BEARER_TOKEN);
    expect(raw).not.toContain("signature-secret-value");
    expect(valueAt(parsed, "request._header")).toBe(REDACTED);
    expectRedactedOrAbsent(valueAt(parsed, "request.path"));
    expect(valueAt(parsed, "status")).toBe(401);
  });

  it("redacts _header at the root", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.error({ _header: `Authorization: Bearer ${BEARER_TOKEN}`, method: "GET" }, "root");
    expect(lastLine().parsed).toMatchObject({ _header: REDACTED, method: "GET" });
  });

  it("keeps the error under an error key free of request internals", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.error({ error: axiosError }, "request failed");
    const { raw, parsed } = lastLine();

    expect(raw).not.toContain(BEARER_TOKEN);
    expect(raw).not.toContain("signature-secret-value");
    expect(valueAt(parsed, "error.code")).toBe("ERR_BAD_REQUEST");
    expect(valueAt(parsed, "error.status")).toBe(401);
  });

  it("redacts the request config of an error wrapped in another error", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.error(Object.assign(new Error("sync failed"), { error: axiosError }), "sync failed");
    const { raw, parsed } = lastLine();

    expect(raw).not.toContain(BEARER_TOKEN);
    expect(valueAt(parsed, "err.error.config")).toBe(REDACTED);
    expect(valueAt(parsed, "err.error.response.config")).toBe(REDACTED);
    expect(valueAt(parsed, "err.error.response.status")).toBe(401);
    expect(axiosError.response?.config.headers.Authorization).toBe(`Bearer ${BEARER_TOKEN}`);
  });

  it("leaves unrelated path fields alone", () => {
    const { testLogger, lastLine } = createTestLogger();
    testLogger.info({ path: "/api/v1/secrets", route: { path: "/api/v1/secrets" } }, "route hit");
    expect(lastLine().parsed).toMatchObject({ path: "/api/v1/secrets", route: { path: "/api/v1/secrets" } });
  });
});

describe("fields repeated on every log line", () => {
  afterEach(() => vi.unstubAllEnvs());

  const requestLine = (host = "app.infisical.com") => {
    const lines: string[] = [];
    const req = { method: "GET", url: "/secrets", host, ip: "192.0.2.1" } as FastifyRequest;
    pino(
      { mixin: severityMixin, formatters: { bindings: processBindings }, serializers: { req: serializeRequest } },
      { write: (line: string) => lines.push(line) }
    )
      .child({ reqId: "req-1" })
      .info({ req }, "request completed");
    return JSON.parse(lines[0]) as Record<string, unknown>;
  };

  it("are left out on Cloud, keeping the request's own fields", () => {
    vi.stubEnv("INFISICAL_CLOUD", "true");
    const line = requestLine();
    expect(line).not.toHaveProperty("pid");
    expect(line).not.toHaveProperty("hostname");
    expect(line).not.toHaveProperty("severity");
    expect(line).not.toHaveProperty("req.host");
    expect(line).toMatchObject({ level: 30, reqId: "req-1", msg: "request completed", req: { url: "/secrets" } });
  });

  it("keep a dedicated subdomain's host on Cloud", () => {
    vi.stubEnv("INFISICAL_CLOUD", "true");
    expect(requestLine("acme.infisical.com")).toMatchObject({ req: { host: "acme.infisical.com" } });
  });

  it("are kept on self-hosted instances", () => {
    vi.stubEnv("INFISICAL_CLOUD", undefined);
    const line = requestLine();
    expect(line.pid).toBe(process.pid);
    expect(line.hostname).toEqual(expect.any(String));
    expect(line).toMatchObject({ severity: "INFO", req: { host: "app.infisical.com" } });
  });
});
