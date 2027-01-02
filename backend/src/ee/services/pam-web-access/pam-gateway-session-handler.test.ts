import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import net, { AddressInfo } from "node:net";

import { afterEach, describe, expect, test, vi } from "vitest";

import { OrgAiAccess, type TAiLookupTool } from "@app/domains/platform/ai/ce/module";

import {
  createFrameDecoder,
  encodeFrame,
  handleGatewayWebAccessSession,
  MAX_GATEWAY_FRAME_BYTES
} from "./pam-gateway-session-handler";
import { SessionEndReason, TSessionContext } from "./pam-web-access-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

class FakeBrowserSocket extends EventEmitter {
  readonly OPEN = 1;

  readyState = 1;

  bufferedAmount = 0;

  sent: string[] = [];

  closed = false;

  send(data: string, cb?: (err?: Error) => void) {
    this.sent.push(data);
    cb?.();
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

type TFakeGateway = {
  port: number;
  received: () => string[];
  send: (msg: unknown) => void;
  sendRaw: (bytes: Buffer) => void;
  stopReading: () => void;
  startReading: () => void;
  close: () => void;
  connected: Promise<void>;
};

const servers: net.Server[] = [];

const startFakeGateway = async (): Promise<TFakeGateway> => {
  const frames: string[] = [];
  let conn: net.Socket | null = null;
  let markConnected = () => {};
  const connected = new Promise<void>((resolve) => {
    markConnected = resolve;
  });
  const decode = createFrameDecoder(1024 * 1024);
  const server = net.createServer((socket) => {
    conn = socket;
    socket.on("data", (chunk: Buffer) => {
      for (const frame of decode(chunk)) frames.push(frame.toString("utf8"));
    });
    markConnected();
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    received: () => frames,
    send: (msg) => conn?.write(encodeFrame(JSON.stringify(msg))),
    sendRaw: (bytes) => conn?.write(bytes),
    stopReading: () => conn?.pause(),
    startReading: () => conn?.resume(),
    close: () => conn?.end(),
    connected
  };
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
    )
  );
});

const buildContext = (relayPort: number, overrides: Partial<TSessionContext> = {}) => {
  const socket = new FakeBrowserSocket();
  const sessionEnds: SessionEndReason[] = [];
  const onCleanup = vi.fn();
  const ctx = {
    socket: socket as unknown as TSessionContext["socket"],
    relayPort,
    resourceName: "orders-db",
    maxRowsReturned: null,
    sessionId: "session-1",
    sendMessage: vi.fn(),
    sendSessionEnd: (reason: SessionEndReason) => sessionEnds.push(reason),
    isNearSessionExpiry: () => false,
    onCleanup,
    earlyMessages: [
      { data: Buffer.from('{"type":"open-connection","id":"early"}'), isBinary: false },
      { data: Buffer.from([1, 2, 3]), isBinary: true }
    ],
    releaseEarlyBuffer: vi.fn(),
    getAiAccess: vi.fn(),
    reserveAiGeneration: vi.fn(),
    generateStructuredOutput: vi.fn(),
    ...overrides
  } satisfies TSessionContext;
  return { ctx, socket, sessionEnds, onCleanup };
};

const waitFor = async (check: () => boolean) => {
  await vi.waitFor(() => {
    if (!check()) throw new Error("not yet");
  });
};

describe("frame codec", () => {
  test("decodes frames split and joined across chunks", () => {
    const decode = createFrameDecoder(1024);
    const stream = Buffer.concat([encodeFrame('{"a":1}'), encodeFrame(""), encodeFrame("héllo")]);
    const frames: string[] = [];
    for (let i = 0; i < stream.length; i += 1) {
      frames.push(...decode(stream.subarray(i, i + 1)).map((frame) => frame.toString("utf8")));
    }
    expect(frames).toEqual(['{"a":1}', "", "héllo"]);
    expect(decode(stream).map((frame) => frame.toString("utf8"))).toEqual(['{"a":1}', "", "héllo"]);
  });

  test("refuses a frame over the limit before buffering it", () => {
    const decode = createFrameDecoder(10);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(11, 0);
    expect(() => decode(header)).toThrow("more than the 10 allowed");
  });

  test("allows results up to 64 MB", () => {
    expect(MAX_GATEWAY_FRAME_BYTES).toBe(64 * 1024 * 1024);
  });
});

describe("handleGatewayWebAccessSession", () => {
  test("sends the account first, then the early browser messages, and relays both ways once ready", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket } = buildContext(gateway.port);

    const session = handleGatewayWebAccessSession(ctx, { accountType: "cockroachdb" });
    await gateway.connected;
    await waitFor(() => gateway.received().length === 2);
    expect(JSON.parse(gateway.received()[0])).toEqual({ resourceName: "orders-db", accountType: "cockroachdb" });
    expect(gateway.received()[1]).toBe('{"type":"open-connection","id":"early"}');
    expect(ctx.releaseEarlyBuffer).toHaveBeenCalled();

    gateway.send({ type: "ready", data: "Connected to orders-db as app\n\n", prompt: "" });
    const result = await session;
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "ready",
      data: "Connected to orders-db as app\n\n",
      prompt: ""
    });

    socket.emit("message", Buffer.from('{"type":"query","sql":"SELECT 1"}'), false);
    socket.emit("message", Buffer.from([9, 9]), true);
    await waitFor(() => gateway.received().length === 3);
    expect(gateway.received()[2]).toBe('{"type":"query","sql":"SELECT 1"}');

    const big = "x".repeat(5 * 1024 * 1024);
    gateway.send({ type: "query-result", rows: [{ big }] });
    await waitFor(() => socket.sent.length === 2);
    expect((JSON.parse(socket.sent[1]) as { rows: { big: string }[] }).rows[0].big).toHaveLength(big.length);

    await result.cleanup();
  });

  test("relays a result without parsing it", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "postgres" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "", prompt: "" });
    const result = await session;

    const parse = vi.spyOn(JSON, "parse");
    const big = "x".repeat(5 * 1024 * 1024);
    gateway.send({ type: "query-result", id: crypto.randomUUID(), rows: [{ big }] });
    await waitFor(() => socket.sent.length === 2);
    const parsedTheResult = parse.mock.calls.some(([text]) => typeof text === "string" && text.length > big.length);
    parse.mockRestore();
    expect(parsedTheResult).toBe(false);
    expect(socket.sent[1].length).toBeGreaterThan(big.length);
    await result.cleanup();
  });

  test("reads a frame whose type isn't written first", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds, onCleanup } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "postgres" });
    await gateway.connected;
    gateway.sendRaw(encodeFrame('{"data":"","prompt":"","type":"ready"}'));
    await session;

    gateway.sendRaw(encodeFrame('{"reason":"Goodbye","type":"session_end"}'));
    gateway.close();
    await waitFor(() => socket.closed);
    expect(sessionEnds).toEqual([]);
    expect(onCleanup).toHaveBeenCalled();
  });

  test("a gateway that stops reading the browser's messages ends the session", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds, onCleanup } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "postgres" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "", prompt: "" });
    await session;

    gateway.stopReading();
    const query = JSON.stringify({ type: "query", sql: "x".repeat(60 * 1024) });
    // Well past what the kernel buffers between the two ends, which the platform then holds
    for (let i = 0; i < 512 && !socket.closed; i += 1) {
      socket.emit("message", Buffer.from(query), false);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    await waitFor(() => socket.closed);
    expect(sessionEnds).toEqual([SessionEndReason.ConnectionLost]);
    expect(onCleanup).toHaveBeenCalled();
    gateway.startReading();
  });

  test("a gateway that closes the session ends it with the platform's reason", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds, onCleanup } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "ssh" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "Connected\r\n", prompt: "" });
    await session;

    gateway.close();
    await waitFor(() => socket.closed);
    expect(sessionEnds).toEqual([SessionEndReason.ConnectionLost]);
    expect(onCleanup).toHaveBeenCalled();
  });

  test("near expiry, a closed session reads as complete", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds } = buildContext(gateway.port, { isNearSessionExpiry: () => true });
    const session = handleGatewayWebAccessSession(ctx, { accountType: "ssh" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "", prompt: "" });
    await session;
    gateway.close();
    await waitFor(() => socket.closed);
    expect(sessionEnds).toEqual([SessionEndReason.SessionCompleted]);
  });

  test("a reason the gateway gave is not followed by another", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds, onCleanup } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "postgres" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "", prompt: "" });
    await session;

    gateway.send({ type: "session_end", reason: "Goodbye" });
    gateway.close();
    await waitFor(() => socket.closed);
    expect(sessionEnds).toEqual([]);
    expect(JSON.parse(socket.sent[socket.sent.length - 1])).toEqual({ type: "session_end", reason: "Goodbye" });
    expect(onCleanup).toHaveBeenCalled();
  });

  test("the platform ending the session closes the tunnel without a second reason", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds, onCleanup } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "postgres" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "", prompt: "" });
    const result = await session;

    await result.cleanup();
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(sessionEnds).toEqual([]);
    expect(onCleanup).not.toHaveBeenCalled();
    expect(socket.closed).toBe(false);
  });

  test("a setup failure relays the gateway's reason and rejects with it", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "mysql" });
    await gateway.connected;
    gateway.send({ type: "output", data: "Failed to connect: access denied\n", prompt: "" });
    gateway.close();

    await expect(session).rejects.toThrow("Failed to connect: access denied");
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "output",
      data: "Failed to connect: access denied\n",
      prompt: ""
    });
  });

  test("an unreachable gateway rejects", async () => {
    const gateway = await startFakeGateway();
    await new Promise<void>((resolve) => {
      servers.pop()?.close(() => resolve());
    });
    const { ctx } = buildContext(gateway.port);
    await expect(handleGatewayWebAccessSession(ctx, { accountType: "postgres" })).rejects.toThrow();
  });

  test("an oversized frame from the gateway ends the tunnel", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket, sessionEnds } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "postgres" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "", prompt: "" });
    await session;

    const header = Buffer.alloc(4);
    header.writeUInt32BE(MAX_GATEWAY_FRAME_BYTES + 1, 0);
    gateway.sendRaw(header);
    await waitFor(() => socket.closed);
    expect(sessionEnds).toEqual([SessionEndReason.ConnectionLost]);
  });
});

describe("handleGatewayWebAccessSession writing SQL with the AI model", () => {
  type TMessage = Record<string, unknown>;
  type TGenerateArgs = { prompt: string; lookups?: TAiLookupTool[]; signal: AbortSignal };

  // The gateway refuses a request whose id isn't a UUID
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  const parse = (raw: string) => JSON.parse(raw) as TMessage;

  const gatewayRequests = (gateway: TFakeGateway, type: string) =>
    gateway
      .received()
      .map(parse)
      .filter((message) => message.type === type);

  const waitForGatewayRequest = async (gateway: TFakeGateway, type: string, count = 1) => {
    await waitFor(() => gatewayRequests(gateway, type).length >= count);
    return gatewayRequests(gateway, type)[count - 1];
  };

  const promptContext = (args: TGenerateArgs) => {
    const start = args.prompt.indexOf("<request>\n") + "<request>\n".length;
    return JSON.parse(args.prompt.slice(start, args.prompt.lastIndexOf("</request>"))) as {
      dialect: string;
      tables: string[];
      tablesWithoutColumns: string[];
    };
  };

  const generateRequest = (overrides: TMessage = {}) => ({
    type: "generate-sql",
    id: crypto.randomUUID(),
    mode: "generate",
    prompt: "the email of every user",
    schema: "public",
    table: "users",
    editorText: "",
    ...overrides
  });

  const startAiSession = async ({
    generate = async () => ({ sql: "SELECT 1" }),
    ...overrides
  }: Partial<TSessionContext> & { generate?: (args: TGenerateArgs) => Promise<TMessage> } = {}) => {
    const gateway = await startFakeGateway();
    const generateStructuredOutput = vi.fn(generate);
    const built = buildContext(gateway.port, {
      earlyMessages: [],
      getAiAccess: vi.fn().mockResolvedValue(OrgAiAccess.Allowed),
      reserveAiGeneration: vi.fn().mockResolvedValue(null),
      generateStructuredOutput: generateStructuredOutput as unknown as TSessionContext["generateStructuredOutput"],
      ...overrides
    });
    const session = handleGatewayWebAccessSession(built.ctx, { accountType: "postgres", dialectName: "Postgres" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "Connected to orders-db as app\n\n", prompt: "" });
    const result = await session;
    const fromBrowser = (message: TMessage) =>
      built.socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    const toBrowser = () => built.socket.sent.map(parse);
    return { gateway, result, generateStructuredOutput, fromBrowser, toBrowser, ...built };
  };

  test("tells the browser the organization's AI model can write SQL", async () => {
    const { toBrowser, result } = await startAiSession();
    expect(toBrowser()[0]).toEqual({
      type: "ready",
      data: "Connected to orders-db as app\n\n",
      prompt: "",
      aiQueryAssist: true,
      aiQueryAssistAccess: OrgAiAccess.Allowed
    });
    await result.cleanup();
  });

  test.each([
    ["has no model", vi.fn().mockResolvedValue(OrgAiAccess.NoModel), OrgAiAccess.NoModel],
    ["denies the user", vi.fn().mockResolvedValue(OrgAiAccess.NoAccess), OrgAiAccess.NoAccess],
    ["can't be read", vi.fn().mockRejectedValue(new Error("database down")), OrgAiAccess.NoModel]
  ])("refuses to write SQL when the organization's AI model %s", async (_, getAiAccess, access) => {
    const { gateway, toBrowser, fromBrowser, generateStructuredOutput, result } = await startAiSession({
      getAiAccess
    });
    expect(toBrowser()[0]).toMatchObject({ type: "ready", aiQueryAssist: false, aiQueryAssistAccess: access });

    const request = generateRequest();
    fromBrowser(request);
    await waitFor(() => toBrowser().length === 2);
    expect(toBrowser()[1]).toEqual({ type: "error", id: request.id, error: "AI isn't available in this session." });
    expect(generateStructuredOutput).not.toHaveBeenCalled();

    // The tunnel keeps order, so anything relayed before this would have arrived first
    const schemas = { type: "get-schemas", id: crypto.randomUUID() };
    fromBrowser(schemas);
    await waitFor(() => gatewayRequests(gateway, "get-schemas").length === 1);
    expect(gateway.received().slice(1).map(parse)).toEqual([schemas]);
    await result.cleanup();
  });

  test("a session that isn't a data explorer never reads the AI model", async () => {
    const gateway = await startFakeGateway();
    const { ctx, socket } = buildContext(gateway.port);
    const session = handleGatewayWebAccessSession(ctx, { accountType: "ssh" });
    await gateway.connected;
    gateway.send({ type: "ready", data: "Connected\r\n", prompt: "" });
    const result = await session;
    expect(JSON.parse(socket.sent[0])).toEqual({ type: "ready", data: "Connected\r\n", prompt: "" });
    expect(ctx.getAiAccess).not.toHaveBeenCalled();
    await result.cleanup();
  });

  test("writes SQL from the tables and columns the gateway reads, none of which reach the browser", async () => {
    const { gateway, toBrowser, fromBrowser, generateStructuredOutput, result } = await startAiSession({
      generate: async (args) => {
        const lookup = await args.lookups![0].run({ tables: ["events"] }, args.signal);
        return { sql: `SELECT email FROM public.users -- ${lookup}` };
      }
    });

    const request = generateRequest();
    fromBrowser(request);

    const tableList = await waitForGatewayRequest(gateway, "get-table-list");
    expect(tableList).toEqual({
      type: "get-table-list",
      id: expect.stringMatching(UUID) as string,
      schema: "public",
      limit: 10_000
    });
    gateway.send({
      type: "table-list",
      id: tableList.id,
      data: [
        { schemaName: "audit", tableName: "events" },
        { schemaName: "public", tableName: "orders" },
        { schemaName: "public", tableName: "users" }
      ]
    });

    const columns = await waitForGatewayRequest(gateway, "get-columns-for-tables");
    expect(columns).toEqual({
      type: "get-columns-for-tables",
      id: expect.stringMatching(UUID) as string,
      tables: [
        { schemaName: "public", tableName: "users" },
        { schemaName: "public", tableName: "orders" },
        { schemaName: "audit", tableName: "events" }
      ],
      limit: 5000
    });
    gateway.send({
      type: "columns-for-tables",
      id: columns.id,
      data: [
        { schemaName: "public", tableName: "orders", name: "id", type: "int4" },
        { schemaName: "public", tableName: "users", name: "id", type: "int4" },
        { schemaName: "public", tableName: "users", name: "email", type: "text" }
      ]
    });

    const lookup = await waitForGatewayRequest(gateway, "get-columns-for-tables", 2);
    expect(lookup.tables).toEqual([{ schemaName: "audit", tableName: "events" }]);
    gateway.send({
      type: "columns-for-tables",
      id: lookup.id,
      data: [{ schemaName: "audit", tableName: "events", name: "at", type: "timestamptz" }]
    });

    await waitFor(() => toBrowser().length === 2);
    expect(toBrowser()[1]).toEqual({
      type: "generated-sql",
      id: request.id,
      sql: expect.stringContaining("SELECT email FROM public.users") as string
    });
    expect(toBrowser()[1].sql).toContain("audit.events(at timestamptz)");

    const context = promptContext(generateStructuredOutput.mock.calls[0][0]);
    expect(context.dialect).toBe("Postgres");
    expect(context.tables).toEqual(["public.users(id int4, email text)", "public.orders(id int4)"]);
    expect(context.tablesWithoutColumns).toEqual(["audit.events"]);

    expect(gatewayRequests(gateway, "generate-sql")).toEqual([]);
    expect(new Set(toBrowser().map((message) => message.type))).toEqual(new Set(["ready", "generated-sql"]));
    await result.cleanup();
  });

  test("tables the gateway can't read leave the model without them, and the gateway's error stays here", async () => {
    const { gateway, toBrowser, fromBrowser, generateStructuredOutput, result } = await startAiSession();

    const request = generateRequest();
    fromBrowser(request);
    const tableList = await waitForGatewayRequest(gateway, "get-table-list");
    gateway.send({ type: "error", id: tableList.id, error: "permission denied for schema public" });

    await waitFor(() => toBrowser().length === 2);
    expect(toBrowser()[1]).toEqual({ type: "generated-sql", id: request.id, sql: "SELECT 1" });
    const context = promptContext(generateStructuredOutput.mock.calls[0][0]);
    expect(context.tables).toEqual([]);
    expect(context.tablesWithoutColumns).toEqual([]);
    await result.cleanup();
  });

  test("the browser can't send the gateway the platform's requests, but gets the gateway's answers to its own", async () => {
    const { gateway, toBrowser, fromBrowser, result } = await startAiSession();

    fromBrowser({ type: "get-table-list", id: crypto.randomUUID(), schema: "public", limit: 10 });
    fromBrowser({
      type: "get-columns-for-tables",
      id: crypto.randomUUID(),
      tables: [{ schemaName: "public", tableName: "users" }],
      limit: 10
    });
    const tables = { type: "get-tables", id: crypto.randomUUID(), schema: "public" };
    fromBrowser(tables);
    await waitFor(() => gateway.received().length === 2);
    expect(parse(gateway.received()[1])).toEqual(tables);

    gateway.send({ type: "error", id: tables.id, error: "permission denied for schema public" });
    await waitFor(() => toBrowser().length === 2);
    expect(toBrowser()[1]).toEqual({ type: "error", id: tables.id, error: "permission denied for schema public" });
    await result.cleanup();
  });

  test("writes one query at a time, and stops one the browser cancels", async () => {
    const { toBrowser, fromBrowser, generateStructuredOutput, result } = await startAiSession({
      generate: (args) =>
        new Promise((_, reject) => {
          args.signal.addEventListener("abort", () => reject(new Error("aborted")));
        })
    });

    const first = generateRequest({ schema: undefined });
    fromBrowser(first);
    await waitFor(() => generateStructuredOutput.mock.calls.length === 1);

    const second = generateRequest({ schema: undefined });
    fromBrowser(second);
    await waitFor(() => toBrowser().length === 2);
    expect(toBrowser()[1]).toEqual({
      type: "error",
      id: second.id,
      error: "Wait for the current AI request to finish, or stop it."
    });

    fromBrowser({ type: "cancel-generate-sql", id: first.id });
    expect(generateStructuredOutput.mock.calls[0][0].signal.aborted).toBe(true);

    fromBrowser(generateRequest({ schema: undefined }));
    await waitFor(() => generateStructuredOutput.mock.calls.length === 2);
    expect(toBrowser()).toHaveLength(2);
    await result.cleanup();
    expect(generateStructuredOutput.mock.calls[1][0].signal.aborted).toBe(true);
  });

  test("ending the session stops the query being written and what it waits for from the gateway", async () => {
    const { gateway, toBrowser, fromBrowser, generateStructuredOutput, result } = await startAiSession();

    fromBrowser(generateRequest());
    await waitForGatewayRequest(gateway, "get-table-list");
    await result.cleanup();
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect(generateStructuredOutput).not.toHaveBeenCalled();
    expect(toBrowser()).toHaveLength(1);
  });
});
