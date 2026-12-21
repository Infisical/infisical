import { EventEmitter } from "node:events";
import net, { AddressInfo } from "node:net";

import { afterEach, describe, expect, test, vi } from "vitest";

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
