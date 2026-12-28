import { EventEmitter } from "node:events";
import http from "node:http";

import { afterEach, describe, expect, test, vi } from "vitest";

import { hasRoomForReply, McpResponse } from "./mcp-request";
import { MCP_LIMITS } from "./protection";

// A response whose bytes stay unsent until the test says the app took them.
class UnreadResponse extends EventEmitter {
  writableFinished = false;

  destroyed = false;

  writeHead() {
    return this;
  }

  end() {
    return this;
  }

  destroy() {
    this.destroyed = true;
    this.emit("close");
  }

  taken() {
    this.writableFinished = true;
    this.emit("finish");
  }
}

const respond = (body: string) => {
  const raw = new UnreadResponse();
  const res = new McpResponse(raw as unknown as http.ServerResponse);
  res.json(200, body);
  return { raw, res };
};
const settled = async (promise: Promise<void>) => {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return done;
};

const limits = MCP_LIMITS as { podUnsentReplyBytes: number };
const podLimit = limits.podUnsentReplyBytes;
afterEach(() => {
  limits.podUnsentReplyBytes = podLimit;
  vi.useRealTimers();
});

describe("a reply the app hasn't read yet", () => {
  test("counts as unsent until the app takes it or its connection closes", async () => {
    const taken = respond("{}");
    expect(await settled(taken.res.whenSent())).toBe(false);
    taken.raw.taken();
    expect(await settled(taken.res.whenSent())).toBe(true);

    const closed = respond("{}");
    closed.raw.destroy();
    expect(await settled(closed.res.whenSent())).toBe(true);
  });

  test("fills the pod's budget, which frees again once it has gone", () => {
    limits.podUnsentReplyBytes = 100;
    const held = respond("x".repeat(80));
    expect(hasRoomForReply(30)).toBe(false);
    expect(hasRoomForReply(20)).toBe(true);
    held.raw.taken();
    expect(hasRoomForReply(30)).toBe(true);
  });

  test("counts its UTF-8 bytes, not its characters", () => {
    limits.podUnsentReplyBytes = 100;
    respond("界".repeat(30));
    expect(hasRoomForReply(11)).toBe(false);
    expect(hasRoomForReply(10)).toBe(true);
  });

  test("loses its connection when it is still unsent after the write timeout", async () => {
    vi.useFakeTimers();
    const { raw, res } = respond("{}");
    vi.advanceTimersByTime(MCP_LIMITS.replyWriteTimeoutMs - 1);
    expect(raw.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(raw.destroyed).toBe(true);
    expect(await settled(res.whenSent())).toBe(true);
  });
});
