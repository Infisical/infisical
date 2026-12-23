import { createHmac } from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";

import { validate as isUuid, version as uuidVersion } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TResolvedServiceHook } from "../../agent-vault-proxy/agent-vault-proxy-types";
import { MCP_LIMITS } from "../protection";
import { askMcpHook, cleanHookText, mcpHookRefusalReply, MCP_HOOK_MAX_ANSWER } from "./mcp-hook-client";
import { buildMcpHookPayload, mcpHookBodyText, mcpHookPicks, signMcpHook, TMcpHookRequest } from "./mcp-hook-payload";

type TStreamOptions = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  signal: AbortSignal;
  allowHttp?: boolean;
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
};

const state = vi.hoisted(() => ({
  allowInternal: false,
  port: 0,
  streams: [] as unknown[],
  refuseConnections: false
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ ALLOW_INTERNAL_IP_CONNECTIONS: state.allowInternal })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

// Stands in for the pinned client: every hook URL reaches the local test server over plain HTTP.
vi.mock("@app/lib/validator/safe-request", async () => {
  const nodeHttp = await import("node:http");
  class SafeStreamConnectTimeoutError extends Error {}
  return {
    SafeStreamConnectTimeoutError,
    openSafeHttpsStream: async (opts: TStreamOptions) => {
      state.streams.push(opts);
      const target = new URL(opts.url);
      if (target.protocol !== "https:" && !(opts.allowHttp && target.protocol === "http:")) {
        throw new Error("Only https:// URLs can be reached.");
      }
      if (state.refuseConnections) {
        throw Object.assign(new Error(`connect ECONNREFUSED ${opts.url}`), { code: "ECONNREFUSED" });
      }
      return new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = nodeHttp.request(
          {
            host: "127.0.0.1",
            port: state.port,
            path: `${target.pathname}${target.search}`,
            method: opts.method,
            headers: opts.headers,
            signal: opts.signal
          },
          resolve
        );
        req.on("error", reject);
        req.end(opts.body);
      });
    }
  };
});

const SECRET = "ascii-signing-secret-for-hooks-0123456789";

type THit = { headers: http.IncomingHttpHeaders; body: Buffer; path: string };
let hits: THit[] = [];
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void = () => {};
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    hits.push({ headers: req.headers, body: Buffer.concat(chunks), path: req.url ?? "" });
    answer(req, res);
  });
});

const answerWith =
  (body: string, status = 200) =>
  (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  };

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  state.port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  hits = [];
  state.streams = [];
  state.allowInternal = false;
  state.refuseConnections = false;
  answer = answerWith(`{"decision":"allow"}`);
});

const hook = (overrides: Partial<TResolvedServiceHook> = {}): TResolvedServiceHook => ({
  id: "hook-1",
  name: "refund-gate",
  url: "https://hooks.example.com/agent-vault/hook",
  secret: SECRET,
  ...overrides
});

const toolCall = (tool: string, id: number | string = 1) =>
  Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: {} } }));

const request = (overrides: Partial<TMcpHookRequest["upstream"]> = {}): TMcpHookRequest => ({
  proxyId: "gw-1",
  session: {
    id: "s-1",
    label: "nightly",
    actor: { type: "user", id: "u-1", name: "Ana", email: "ana@acme.com" },
    onBehalfOf: null,
    metadata: { ticket: "T-1", area: "billing" },
    source: "app",
    client: { id: "https://claude.ai/oauth", name: "Claude", host: "claude.ai", key: "claude" }
  },
  service: { id: "svc-1", name: "linear", accessBundleId: "b-1", accessBundleName: "support" },
  upstream: {
    method: "POST",
    url: "https://mcp.linear.app/mcp?api_key=tok-in-query",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": "upstream-session",
      "Mcp-Param-Team": "core",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "create_issue"
    },
    body: toolCall("create_issue"),
    ...overrides
  }
});

const ask = (h = hook(), req = request(), signal = new AbortController().signal, orgId = "org-1") =>
  askMcpHook({ hook: h, payload: req, signal, orgId });

const onlyHit = () => {
  expect(hits).toHaveLength(1);
  return hits[0];
};

describe("signMcpHook", () => {
  it("matches the Standard Webhooks reference vector and the CLI's raw-secret signature", () => {
    const key = Buffer.from("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "base64");
    expect(signMcpHook(key, "msg_p5jXN8AQM9LWM0D4loKWxJek", "1614265330", Buffer.from(`{"test": 2432232314}`))).toBe(
      "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="
    );
    expect(
      signMcpHook(SECRET, "018f3b4e-2a1c-7d10-9b2e-4c5d6e7f8091", "1731400000", Buffer.from(`{"version":"1"}`))
    ).toBe("v1,Pj2Kn6ZHUNV4QQBD/0I/iER+DqTM4B6tGUwlrVb7W4g=");
  });
});

describe("askMcpHook", () => {
  it("signs the call so the secret verifies it, and sends one delivery id everywhere", async () => {
    const before = Math.floor(Date.now() / 1000);
    const result = await ask();
    expect(result.allowed).toBe(true);

    const hit = onlyHit();
    const id = hit.headers["webhook-id"] as string;
    expect(isUuid(id) && uuidVersion(id)).toBe(7);
    expect(hit.headers["idempotency-key"]).toBe(id);
    expect((JSON.parse(hit.body.toString()) as { deliveryId: string }).deliveryId).toBe(id);
    expect(result.allowed && result.logFields?.deliveryId).toBe(id);

    const ts = Number(hit.headers["webhook-timestamp"]);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    const expected = `v1,${createHmac("sha256", SECRET).update(`${id}.${ts}.`).update(hit.body).digest("base64")}`;
    expect(hit.headers["webhook-signature"]).toBe(expected);
    expect(hit.headers["content-type"]).toBe("application/json");
    expect(hit.headers["accept-encoding"]).toBe("identity");
    expect(hit.path).toBe("/agent-vault/hook");
  });

  it("sends the CLI's payload, with the managed gateway as the proxy", async () => {
    await ask();
    const body = onlyHit().body.toString();
    const id = (JSON.parse(body) as { deliveryId: string }).deliveryId;
    expect(body).toBe(
      `{"version":"1","deliveryId":"${id}","proxy":{"id":"gw-1","version":"managed"},` +
        `"hook":{"id":"hook-1","name":"refund-gate"},` +
        `"session":{"id":"s-1","label":"nightly","actor":{"type":"user","id":"u-1","name":"Ana","email":"ana@acme.com"},` +
        `"onBehalfOf":null,"metadata":{"area":"billing","ticket":"T-1"},"source":"app",` +
        `"client":{"id":"https://claude.ai/oauth","name":"Claude","host":"claude.ai","key":"claude"}},` +
        `"service":{"id":"svc-1","name":"linear","type":"mcp","accessBundle":{"id":"b-1","name":"support"}},` +
        `"request":{"method":"POST","scheme":"https","host":"mcp.linear.app","port":"443","path":"/mcp","query":"",` +
        `"headers":{"accept":["application/json, text/event-stream"],"content-type":["application/json"],` +
        `"mcp-method":["tools/call"],"mcp-name":["create_issue"]},` +
        `"body":${JSON.stringify(toolCall("create_issue").toString())},"bodyEncoding":"utf8","bodyTruncated":false},` +
        `"mcp":{"calls":[{"id":1,"method":"tools/call","tool":"create_issue"}],"parsed":true},"connection":null}`
    );
  });

  it("allows only on an exact allow", async () => {
    answer = answerWith(`{"decision":"allow","reason":"ok"}`);
    const result = await ask();
    expect(result).toMatchObject({ allowed: true, logFields: { hook: "allow", hookReason: "ok" } });
  });

  it.each([
    ["server error", "", 500, "status_500"],
    ["unauthorized", "", 401, "status_401"],
    ["redirect", "", 302, "redirect"],
    ["not JSON", "allow", 200, "invalid_json"],
    ["empty", "", 200, "invalid_json"],
    ["array", `["allow"]`, 200, "invalid_json"],
    ["string", `"allow"`, 200, "invalid_json"],
    ["message not a string", `{"decision":"allow","message":5}`, 200, "invalid_json"],
    ["decision not a string", `{"decision":true}`, 200, "invalid_json"],
    ["no decision", "{}", 200, "bad_decision"],
    ["null", "null", 200, "bad_decision"],
    ["capitalised value", `{"decision":"Allow"}`, 200, "bad_decision"],
    ["unknown", `{"decision":"maybe"}`, 200, "bad_decision"],
    ["a second decision in another case", `{"decision":"allow","DECISION":"deny"}`, 200, "bad_decision"],
    ["a decision key in another case", `{"Decision":"allow"}`, 200, "bad_decision"],
    ["over the cap", `{"decision":"allow","reason":"${"a".repeat(MCP_HOOK_MAX_ANSWER)}"}`, 200, "too_large"]
  ])("fails closed on %s", async (_name, body, status, cause) => {
    answer = answerWith(body, status);
    const result = await ask();
    expect(result.allowed).toBe(false);
    if (result.allowed) return;
    expect(result.refusal).toEqual({
      code: "hook-failed",
      message: "The hook server for this service didn't give a usable answer, so the request was not sent.",
      decision: "error"
    });
    expect(result.logFields).toMatchObject({ hook: "failed", hookCause: cause });
    expect(result.sessionLogHook).toMatchObject({ decision: "failed", cause });
  });

  it("reads an answer just under the cap", async () => {
    const prefix = `{"decision":"deny","reason":"`;
    const suffix = `"}`;
    answer = answerWith(`${prefix}${"a".repeat(MCP_HOOK_MAX_ANSWER - prefix.length - suffix.length)}${suffix}`);
    const result = await ask();
    expect(result.allowed).toBe(false);
    if (result.allowed) return;
    expect(result.refusal.code).toBe("hook-denied");
    expect(result.sessionLogHook.reason).toHaveLength(512);
  });

  it("passes on a deny's cleaned message, and keeps the message out of the session log", async () => {
    answer = answerWith(`{"decision":"deny","message":"Ask Ana\\nfirst.","reason":"needs approval"}`);
    const result = await ask();
    expect(result.allowed).toBe(false);
    if (result.allowed) return;
    expect(result.refusal).toEqual({ code: "hook-denied", message: "Ask Ana first.", decision: "blocked" });
    expect(result.sessionLogHook).toEqual({
      decision: "deny",
      reason: "needs approval",
      durationMs: expect.any(Number) as number,
      deliveryId: expect.any(String) as string
    });
  });

  it("uses the default text for a deny with no message", async () => {
    answer = answerWith(`{"decision":"deny"}`);
    const result = await ask();
    expect(!result.allowed && result.refusal.message).toBe("Your organization's hook refused this request.");
  });

  it("times out a hook that stalls after its headers", async () => {
    answer = (_req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write(`{"decision":`);
    };
    const start = Date.now();
    const result = await ask();
    const elapsed = Date.now() - start;
    expect(!result.allowed && result.logFields.hookCause).toBe("timeout");
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(5000);
  });

  it("ends the call when the caller goes away", async () => {
    answer = () => {};
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const start = Date.now();
    const result = await ask(hook(), request(), controller.signal);
    expect(result.allowed).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it.each([
    ["ftp://hooks.example.com/x", SECRET],
    ["https:///no-host", SECRET],
    ["://bad", SECRET],
    ["https://hooks.example.com/x", ""]
  ])("always fails a hook it can't use (%s)", async (url, secret) => {
    const result = await ask(hook({ url, secret }));
    expect(!result.allowed && result.logFields.hookCause).toBe("broken_config");
    expect(state.streams).toHaveLength(0);
  });

  it("logs no path, query, signature or payload of a failed call", async () => {
    state.refuseConnections = true;
    const result = await ask(hook({ url: "https://hooks.example.com:8443/services/T123/tok-in-path?x=tok-in-query" }));
    expect(result.allowed).toBe(false);
    if (result.allowed) return;
    const logged = JSON.stringify([result.logFields, result.sessionLogHook]);
    for (const secret of ["tok-in-path", "tok-in-query", "v1,", "create_issue", SECRET]) {
      expect(logged).not.toContain(secret);
    }
    expect(result.logFields).toMatchObject({
      hookUrl: "https://hooks.example.com:8443",
      hookCause: "unreachable",
      hookError: "the connection failed (ECONNREFUSED)"
    });
  });

  it("refuses an http:// hook unless every address is private and the instance allows private addresses", async () => {
    let result = await ask(hook({ url: "http://10.0.0.5/hook" }));
    expect(!result.allowed && result.logFields.hookCause).toBe("unreachable");
    expect(state.streams).toHaveLength(0);

    state.allowInternal = true;
    result = await ask(hook({ url: "http://8.8.8.8/hook" }));
    expect(!result.allowed && result.logFields.hookCause).toBe("unreachable");

    result = await ask(hook({ url: "http://10.0.0.5/hook" }));
    expect(result.allowed).toBe(true);
    expect((state.streams[0] as TStreamOptions).allowHttp).toBe(true);
  });

  it("allows an http:// hook only to addresses that stay on the operator's network", async () => {
    state.allowInternal = true;
    const local = ["127.0.0.1", "192.168.1.9", "169.254.10.10", "100.64.0.7", "[fd00::5]", "[fe80::1]", "[::1]"];
    for (const host of local) {
      // eslint-disable-next-line no-await-in-loop
      const result = await ask(hook({ url: `http://${host}/hook` }));
      expect(result.allowed, host).toBe(true);
    }

    // NAT64 and 6to4 carry a public IPv4 address, and the benchmarking range is routable: all "reserved", not local.
    const routable = ["[64:ff9b::808:808]", "[2002:808:808::1]", "198.18.0.1", "[::ffff:8.8.8.8]"];
    const sent = state.streams.length;
    for (const host of routable) {
      // eslint-disable-next-line no-await-in-loop
      const result = await ask(hook({ url: `http://${host}/hook` }));
      expect(!result.allowed && result.logFields.hookCause, host).toBe("unreachable");
    }
    expect(state.streams).toHaveLength(sent);

    const resolve = vi.fn(async () => [
      { address: "10.0.0.5", family: 4 },
      { address: "64:ff9b::a00:5", family: 6 }
    ]);
    const viaDns64 = await askMcpHook({
      hook: hook({ url: "http://hooks.internal/hook" }),
      payload: request(),
      signal: new AbortController().signal,
      orgId: "org-1",
      resolve
    });
    expect(!viaDns64.allowed && viaDns64.logFields.hookCause).toBe("unreachable");
  });

  it("reuses Infisical's own addresses for as long as the gateway's other outbound calls do", async () => {
    await ask(hook());
    expect((state.streams[0] as TStreamOptions & { reservedIpsMaxAgeMs?: number }).reservedIpsMaxAgeMs).toBe(
      MCP_LIMITS.reservedIpsMaxAgeMs
    );
  });

  it("pins an http:// hook to the private addresses it checked", async () => {
    state.allowInternal = true;
    const resolve = vi.fn(async () => [{ address: "192.168.1.9", family: 4 }]);
    const result = await askMcpHook({
      hook: hook({ url: "http://hooks.internal/hook" }),
      payload: request(),
      signal: new AbortController().signal,
      orgId: "org-1",
      resolve
    });
    expect(result.allowed).toBe(true);
    const stream = state.streams[0] as TStreamOptions;
    expect(stream.allowHttp).toBe(true);
    expect(await stream.resolve!("hooks.internal")).toEqual([{ address: "192.168.1.9", family: 4 }]);
    expect(resolve).toHaveBeenCalledTimes(1);

    resolve.mockResolvedValueOnce([
      { address: "192.168.1.9", family: 4 },
      { address: "8.8.8.8", family: 4 }
    ]);
    const mixed = await askMcpHook({
      hook: hook({ url: "http://hooks.internal/hook" }),
      payload: request(),
      signal: new AbortController().signal,
      orgId: "org-1",
      resolve
    });
    expect(!mixed.allowed && mixed.logFields.hookCause).toBe("unreachable");
  });

  it("refuses a call over the org's hook calls in flight", async () => {
    const held: http.ServerResponse[] = [];
    answer = (_req, res) => {
      held.push(res);
    };
    const calls = Array.from({ length: 33 }, () => ask(hook(), request(), new AbortController().signal, "org-busy"));
    const other = ask(hook(), request(), new AbortController().signal, "org-other");
    await new Promise((resolve) => {
      setTimeout(resolve, 700);
    });
    for (const res of held.splice(0)) answerWith(`{"decision":"allow"}`)({} as http.IncomingMessage, res);
    answer = answerWith(`{"decision":"allow"}`);
    const results = await Promise.all(calls);
    const busy = results.filter((r) => !r.allowed && r.logFields.hookCause === "busy");
    expect(busy).toHaveLength(1);
    expect((await other).allowed).toBe(true);
  });

  it("doesn't ask about a request its tool narrowing leaves out", async () => {
    const result = await ask(hook({ tools: ["delete_issue"] }), request({ headers: {} }));
    expect(result).toEqual({ allowed: true });
    expect(hits).toHaveLength(0);
  });

  it("never throws, even for an upstream URL it can't read", async () => {
    const result = await ask(hook(), request({ url: "not a url" }));
    expect(result.allowed).toBe(false);
    expect(!result.allowed && result.refusal.code).toBe("hook-failed");
  });
});

describe("mcpHookPicks", () => {
  const calls = (...tools: string[]) => ({
    calls: [{ method: "initialize" }, ...tools.map((tool) => ({ method: "tools/call", ...(tool ? { tool } : {}) }))],
    parsed: true
  });
  it.each([
    ["no narrowing picks every request", undefined, {}, calls("a"), true],
    ["an empty list is no narrowing", [], {}, calls("a"), true],
    ["a listed tool", ["delete_issue"], {}, calls("delete_issue"), true],
    ["an unlisted tool", ["delete_issue"], {}, calls("create_issue"), false],
    ["tools compare exactly", ["delete_issue"], {}, calls("Delete_Issue"), false],
    ["a listed tool in a batch", ["delete_issue"], {}, calls("create_issue", "delete_issue"), true],
    ["a tools/call naming no tool", ["delete_issue"], {}, calls(""), true],
    ["a tool named only in Mcp-Name", ["delete_issue"], { "Mcp-Name": "delete_issue" }, calls("create_issue"), true],
    ["an unparseable body", ["delete_issue"], {}, { calls: [], parsed: false }, true],
    ["a request with no body", ["delete_issue"], {}, null, false]
  ])("%s", (_name, tools, headers, mcp, want) => {
    expect(mcpHookPicks({ tools }, headers, mcp)).toBe(want);
  });

  it("ignores methods and paths on an MCP service", () => {
    const built = buildMcpHookPayload(
      { ...hook(), methods: ["DELETE"], paths: ["/x"] } as TResolvedServiceHook,
      request()
    );
    expect(built).not.toBeNull();
  });
});

describe("the request part of the payload", () => {
  it("leaves a body it can't read whole unparsed, and marks it truncated", () => {
    const big = Buffer.from(
      JSON.stringify({ method: "tools/call", params: { name: "x", pad: "a".repeat(1024 * 1024) } })
    );
    const built = buildMcpHookPayload(hook({ tools: ["delete_issue"] }), request({ body: big }))!;
    expect(built.mcp).toEqual({ calls: [], parsed: false });
    expect((built.payload.request as { bodyTruncated: boolean }).bodyTruncated).toBe(true);
  });

  it.each([
    ["a key in another case", `{"jsonrpc":"2.0","id":1,"Method":"tools/call","params":{"name":"x"}}`],
    ["a name in another case", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"Name":"x"}}`],
    ["an empty tool name", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":""}}`],
    ["a batch with a non-object", `[{"jsonrpc":"2.0","id":1,"method":"ping"},[]]`],
    ["a method that isn't a string", `{"jsonrpc":"2.0","id":1,"method":5}`]
  ])("leaves %s unparsed", (_name, body) => {
    const built = buildMcpHookPayload(hook(), request({ body: Buffer.from(body) }));
    expect(built?.mcp.parsed).toBe(false);
  });

  it("leaves a body in another charset unparsed", () => {
    const built = buildMcpHookPayload(
      hook(),
      request({ headers: { "Content-Type": "application/json; charset=utf-7" } })
    );
    expect(built?.mcp.parsed).toBe(false);
  });

  it("keeps a batch's ids as sent, and an invalid id as null", () => {
    const body = Buffer.from(
      `[{"id":"a","method":"tools/call","params":{"name":"t"}},{"id":{},"method":"ping"},{"method":"notifications/initialized"}]`
    );
    const built = buildMcpHookPayload(hook(), request({ body }));
    expect(built?.payload.mcp).toEqual({
      calls: [
        { id: "a", method: "tools/call", tool: "t" },
        { id: null, method: "ping" },
        { method: "notifications/initialized" }
      ],
      parsed: true
    });
  });

  it("sends the body as text, or base64 when it isn't UTF-8 or is compressed", () => {
    expect(mcpHookBodyText(Buffer.from("h\xc3", "latin1"), true, {})).toEqual({ body: "h", bodyEncoding: "utf8" });
    expect(mcpHookBodyText(Buffer.from("h\xc3", "latin1"), false, {}).bodyEncoding).toBe("base64");
    expect(mcpHookBodyText(Buffer.from("plain"), false, { "Content-Encoding": "gzip" })).toEqual({
      body: Buffer.from("plain").toString("base64"),
      bodyEncoding: "base64"
    });
  });

  it("sends an empty metadata object and no bundle when there are none", () => {
    const req = request();
    req.session.metadata = {};
    req.service.accessBundleId = null;
    req.service.accessBundleName = null;
    const built = buildMcpHookPayload(hook(), req)!;
    expect((built.payload.session as { metadata: unknown }).metadata).toEqual({});
    expect((built.payload.service as { accessBundle: unknown }).accessBundle).toBeNull();
  });
});

describe("cleanHookText", () => {
  it("drops control and invisible characters and cuts on a character boundary", () => {
    expect(cleanHookText(" ok\x00\x1b[31m​red‮\nnext\tline �", 2048)).toBe("ok[31mred next line �");
    const long = cleanHookText("é".repeat(2048), 2048);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(long)).toBeGreaterThanOrEqual(2047);
  });
});

describe("mcpHookRefusalReply", () => {
  it("answers a tool call with a tool error and anything else with a JSON-RPC error", () => {
    const refusal = { code: "hook-denied" as const, message: "Ask Ana first.", decision: "blocked" as const };
    expect(mcpHookRefusalReply(refusal, { id: 7, method: "tools/call" })).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { isError: true, content: [{ type: "text", text: "Ask Ana first." }] }
    });
    expect(mcpHookRefusalReply(refusal, { id: "x", method: "tools/list" })).toEqual({
      jsonrpc: "2.0",
      id: "x",
      error: { code: -31000, message: "Ask Ana first." }
    });
  });
});

describe("a database connection", () => {
  const connectionRequest = () => {
    const { upstream, ...rest } = request();
    expect(upstream).toBeDefined();
    return {
      ...rest,
      service: { ...rest.service, name: "orders", type: "postgres" },
      connection: { host: "db.example.com", port: 5432, database: "app" }
    };
  };

  it("is asked about with the CLI's connection payload, whatever the hook's narrowing", async () => {
    const decision = await ask(hook({ tools: ["create_issue"], methods: ["GET"] }), connectionRequest() as never);
    expect(decision.allowed).toBe(true);
    const sent = JSON.parse(onlyHit().body.toString()) as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual([
      "version",
      "deliveryId",
      "proxy",
      "hook",
      "session",
      "service",
      "request",
      "mcp",
      "connection"
    ]);
    expect(sent.service).toEqual({
      id: "svc-1",
      name: "orders",
      type: "postgres",
      accessBundle: { id: "b-1", name: "support" }
    });
    expect(sent.request).toBeNull();
    expect(sent.mcp).toBeNull();
    expect(sent.connection).toEqual({ host: "db.example.com", port: "5432", database: "app" });
  });

  it("is refused with the connection texts, a deny's own message cut to 1 KiB", async () => {
    answer = answerWith(JSON.stringify({ decision: "deny" }));
    const denied = await ask(hook(), connectionRequest() as never);
    expect(!denied.allowed && denied.refusal.message).toBe("Your organization's hook refused this connection.");

    answer = answerWith(JSON.stringify({ decision: "deny", message: "x".repeat(1500) }));
    const long = await ask(hook(), connectionRequest() as never);
    expect(!long.allowed && long.refusal.message).toBe("x".repeat(1024));

    answer = answerWith("not json");
    const failed = await ask(hook(), connectionRequest() as never);
    expect(!failed.allowed && failed.refusal).toEqual({
      code: "hook-failed",
      message: "The hook server for this service didn't give a usable answer, so the connection was not opened.",
      decision: "error"
    });
  });
});
