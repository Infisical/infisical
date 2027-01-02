import { connect } from "node:net";

import Fastify, { FastifyInstance } from "fastify";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { RateLimitError } from "@app/lib/errors";
import { serializeRequest } from "@app/lib/logger/logger";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";

import { RequestLogController } from "./request-log-controller";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false })
}));

type TLogLine = Record<string, unknown> & { msg: string };

const servers: FastifyInstance[] = [];

const startServer = async () => {
  const lines: TLogLine[] = [];
  const server = Fastify({
    loggerInstance: pino(
      { serializers: { req: serializeRequest } },
      { write: (line: string) => lines.push(JSON.parse(line) as TLogLine) }
    ),
    logController: new RequestLogController()
  });
  servers.push(server as unknown as FastifyInstance);
  await server.register(fastifyErrHandler as never);

  let probeStatus = 200;
  server.get("/api/status", async (_req, res) => res.status(probeStatus).send({}));
  server.get("/secrets", async (req) => {
    Object.assign(req, { actor: { id: "identity-1", type: "identity", orgId: "org-1" } });
    return {};
  });
  server.get("/limited", async () => {
    throw new RateLimitError({ message: "Rate limit exceeded. Please try again in 5 seconds" });
  });
  server.get("/hangs", () => new Promise(() => {}));
  server.get("/streams", (_req, res) => {
    res.hijack();
    res.raw.writeHead(200);
    res.raw.write("first chunk");
  });
  server.post("/login", async (req) => {
    req.loginIdentity = { identityId: "identity-2", orgId: "org-2" };
    return {};
  });

  await server.listen({ port: 0, host: "127.0.0.1" });
  const { port } = server.server.address() as { port: number };
  return {
    get: (path: string) => fetch(`http://127.0.0.1:${port}${path}`),
    post: (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST" }),
    disconnectFrom: (path: string) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`, () => setTimeout(() => socket.destroy(), 50));
      });
    },
    failProbe: () => {
      probeStatus = 503;
    },
    requestLines: () => lines.filter(({ msg }) => msg.includes("request"))
  };
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("RequestLogController", () => {
  test("writes one line that says what was called, by whom and how it ended", async () => {
    const { get, requestLines } = await startServer();
    await get("/secrets?environment=prod");

    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    const [line] = requestLines();
    expect(line).toMatchObject({
      msg: "request completed",
      req: { method: "GET", url: "/secrets?environment=prod", remoteAddress: "127.0.0.1" },
      res: { statusCode: 200 },
      orgId: "org-1",
      actorId: "identity-1",
      actorType: "identity"
    });
    expect(line.reqId).toBeDefined();
    expect(line.responseTime).toSatisfy(Number.isInteger);
  });

  test("logs a status probe only when it fails", async () => {
    const { get, failProbe, requestLines } = await startServer();
    await get("/api/status");
    failProbe();
    await get("/api/status");

    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    expect(requestLines()[0]).toMatchObject({ res: { statusCode: 503 } });
  });

  test("keeps the reason of a rate-limited request on its only line", async () => {
    const { get, requestLines } = await startServer();
    await get("/limited");

    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    expect(requestLines()[0]).toMatchObject({
      msg: "request completed",
      res: { statusCode: 429 },
      rateLimitMessage: "Rate limit exceeded. Please try again in 5 seconds"
    });
  });

  test("logs a request whose client disconnects before the response", async () => {
    const { disconnectFrom, requestLines } = await startServer();
    disconnectFrom("/hangs");

    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    expect(requestLines()[0]).toMatchObject({
      msg: "request closed before completing",
      req: { method: "GET", url: "/hangs" }
    });
    expect(requestLines()[0]).not.toHaveProperty("res");
  });

  test("keeps the status of a response that was cut off partway", async () => {
    const { disconnectFrom, requestLines } = await startServer();
    disconnectFrom("/streams");

    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    expect(requestLines()[0]).toMatchObject({ msg: "request closed before completing", res: { statusCode: 200 } });
  });

  test("names the machine identity that logged in without a token", async () => {
    const { post, requestLines } = await startServer();
    await post("/login");

    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    expect(requestLines()[0]).toMatchObject({ orgId: "org-2", actorId: "identity-2", actorType: "identity" });
  });
});
