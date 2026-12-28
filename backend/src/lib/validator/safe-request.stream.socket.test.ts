import http from "node:http";
import net, { type AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { agentCache } from "./agent-pool";
import {
  getStreamAgentPoolStats,
  openSafeHttpsStream,
  SafeStreamConnectTimeoutError,
  STREAM_AGENT_CACHE_MAX
} from "./safe-request";

// Like `safe-request.socket.test.ts`, this drives real loopback sockets rather than a mocked transport: what is under
// test is what happens on the wire (a redirect not followed, a handshake that never completes, a body cut off mid-way).
const { configState } = vi.hoisted(() => ({
  configState: {
    isDevelopmentMode: false,
    ALLOW_INTERNAL_IP_CONNECTIONS: true,
    SAFE_REQUEST_FORCE_DIRECT_EGRESS: false,
    SITE_URL: "https://infisical.example",
    REDIS_URL: "redis://internal-redis:6379",
    DB_HOST: "internal-db"
  }
}));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => configState }));
vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: vi.fn(async () => undefined)
}));
vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

const readAll = async (res: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
};

describe("openSafeHttpsStream", () => {
  let server: http.Server;
  let port: number;
  let silent: net.Server;
  let silentPort: number;
  const seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const held: net.Socket[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        if (req.url === "/redirect") {
          res.writeHead(302, { location: `http://127.0.0.1:${port}/target` });
          res.end();
        } else if (req.url === "/slow-body") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: first\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(`{"ok":true}`);
        }
      });
    });
    port = await listen(server);
    // Accepts the connection and never speaks, like a host whose TLS handshake never completes.
    silent = net.createServer((socket) => {
      held.push(socket);
    });
    silentPort = await listen(silent);
  });

  afterAll(async () => {
    held.forEach((socket) => socket.destroy());
    server.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => {
        server.close(resolve);
      }),
      new Promise((resolve) => {
        silent.close(resolve);
      })
    ]);
  });

  beforeEach(() => {
    seen.length = 0;
  });

  const open = (path: string, overrides: Partial<Parameters<typeof openSafeHttpsStream>[0]> = {}) =>
    openSafeHttpsStream({
      url: `http://127.0.0.1:${port}${path}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.from(`{"n":1}`),
      signal: new AbortController().signal,
      connectTimeoutMs: 2_000,
      allowHttp: true,
      ...overrides
    });

  it("refuses anything but https unless the caller allows http", async () => {
    await expect(open("/ok", { allowHttp: false })).rejects.toThrow("Only https:// URLs can be reached.");
    await expect(open("/ok", { url: "ftp://127.0.0.1/x" })).rejects.toThrow("Only https:// URLs can be reached.");
    await expect(open("/ok", { url: "ftp://127.0.0.1/x", allowHttp: false })).rejects.toThrow(
      "Only https:// URLs can be reached."
    );
    expect(seen).toHaveLength(0);
  });

  it("sends the request as given and hands the response back unread", async () => {
    const res = await open("/ok", { headers: { "content-type": "application/json", "x-test": "1" } });
    expect(res.statusCode).toBe(200);
    expect(await readAll(res)).toBe(`{"ok":true}`);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/ok", body: `{"n":1}` });
    expect(seen[0].headers["x-test"]).toBe("1");
  });

  it("hands a redirect back instead of following it", async () => {
    const res = await open("/redirect");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("/target");
    res.resume();
    expect(seen.map((request) => request.url)).toEqual(["/redirect"]);
  });

  it("gives up when the handshake doesn't complete within the connect timeout", async () => {
    const started = Date.now();
    await expect(
      open("/", { url: `https://127.0.0.1:${silentPort}/`, connectTimeoutMs: 150, allowHttp: false })
    ).rejects.toBeInstanceOf(SafeStreamConnectTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("a request waiting for a free connection isn't timed out while it waits, and the cap sets how many connect", async () => {
    const first = new AbortController();
    const holding = await open("/slow-body", { maxSockets: 1, signal: first.signal });
    let waitingSettled = false;
    const waiting = open("/ok", { maxSockets: 1, connectTimeoutMs: 100 }).finally(() => {
      waitingSettled = true;
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });
    expect(waitingSettled).toBe(false);
    first.abort();
    holding.resume();
    const res = await waiting;
    expect(res.statusCode).toBe(200);
    expect(await readAll(res)).toBe(`{"ok":true}`);
  });

  it("the connect timer doesn't cut a response that takes longer than it once connected", async () => {
    const controller = new AbortController();
    const res = await open("/slow-body", { connectTimeoutMs: 100, signal: controller.signal });
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
    expect(res.destroyed).toBe(false);
    controller.abort();
  });

  it("an abort mid-body ends the response the caller is reading", async () => {
    const controller = new AbortController();
    const res = await open("/slow-body", { signal: controller.signal });
    const reading = readAll(res);
    setTimeout(() => controller.abort(), 50);
    await expect(reading).rejects.toMatchObject({ message: "aborted" });
    expect(res.destroyed).toBe(true);
  });

  it("a signal aborted before the request is sent sends nothing", async () => {
    await expect(open("/ok", { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(0);
  });

  it("uses its own bounded agent pool, never the one shared with secret syncs and app connections", async () => {
    const sharedBefore = [...agentCache.keys()];
    const res = await open("/ok");
    res.resume();
    expect([...agentCache.keys()]).toEqual(sharedBefore);
    expect(getStreamAgentPoolStats().size).toBeGreaterThan(0);

    // Each distinct host is a new agent; past the cap the least recently used is dropped.
    for (let i = 0; i < STREAM_AGENT_CACHE_MAX + 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await open("/ok", {
        url: `http://host-${i}.test:${port}/ok`,
        resolve: async () => [{ address: "127.0.0.1", family: 4 }]
      }).then((response) => response.resume());
    }
    expect(getStreamAgentPoolStats()).toEqual({ size: STREAM_AGENT_CACHE_MAX, max: STREAM_AGENT_CACHE_MAX });
    expect([...agentCache.keys()]).toEqual(sharedBefore);
  });
});
