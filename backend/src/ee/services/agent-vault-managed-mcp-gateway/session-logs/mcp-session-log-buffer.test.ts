import { describe, expect, test, vi } from "vitest";

import { QueueJobs, QueueName } from "@app/queue";

import { managedSessionLogBufferFactory } from "./mcp-session-log-buffer";
import { TManagedSessionLogRow } from "./mcp-session-log-chunk-fns";
import {
  MCP_SESSION_LOG_GLOBAL_CAP_BYTES,
  MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT,
  MCP_SESSION_LOG_ORG_CAP_BYTES
} from "./mcp-session-log-constants";
import { McpSessionLogDropReason, recordMcpSessionLogRowsDropped } from "./mcp-session-log-metrics";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./mcp-session-log-metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-session-log-metrics")>()),
  recordMcpSessionLogRowsDropped: vi.fn()
}));

const row: TManagedSessionLogRow = {
  ts: "2026-09-16T10:31:04.221Z",
  method: "POST",
  host: "mcp.linear.app",
  port: "443",
  path: "/mcp",
  status: 200,
  decision: "brokered",
  service: "linear",
  accessBundle: null,
  serviceType: "mcp"
};

const input = (overrides: Partial<TManagedSessionLogRow> = {}) => ({
  orgId: "org-1",
  projectId: "project-1",
  sessionId: "session-1",
  proxyId: "proxy-1",
  row: { ...row, ...overrides }
});

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const build = (evalScript: (...args: unknown[]) => Promise<unknown>, enforceTenantLimits = true) => {
  const queue = vi.fn(async () => {});
  const keyStore = { evalScript: vi.fn(evalScript) };
  const buffer = managedSessionLogBufferFactory({ keyStore, queueService: { queue }, enforceTenantLimits });
  return { buffer, keyStore, queue };
};

describe("recording a managed MCP gateway session log row", () => {
  test("queues an upload for the session when the buffer says it reached the trigger", async () => {
    const { buffer, queue } = build(async () => [1, 1]);
    buffer.record(input());
    await settle();

    expect(queue).toHaveBeenCalledWith(
      QueueName.AgentVaultSessionLogFlush,
      QueueJobs.AgentVaultSessionLogFlush,
      { sessionId: "session-1", orgId: "org-1", proxyId: "proxy-1" },
      expect.objectContaining({ deduplication: { id: "session-1", keepLastIfActive: true } })
    );
  });

  test("queues nothing for a row below the trigger or over a cap", async () => {
    const outcomes = [
      [1, 0],
      [0, "org"]
    ];
    const { buffer, queue } = build(async () => outcomes.shift());
    buffer.record(input());
    buffer.record(input());
    await settle();
    expect(queue).not.toHaveBeenCalled();
  });

  test("applies the per-org cap only where tenant limits are enforced", async () => {
    const capsSent = async (enforceTenantLimits: boolean) => {
      const { buffer, keyStore } = build(async () => [1, 0, 0], enforceTenantLimits);
      buffer.record(input());
      await settle();
      const [, keys, args] = keyStore.evalScript.mock.calls[0] as [string, string[], (string | number)[]];
      expect(keys.every((key) => key.startsWith("agent-vault-mcp-log:v1:{av-mcp-log}:"))).toBe(true);
      return { org: args[3], global: args[4] };
    };

    expect(await capsSent(true)).toEqual({
      org: MCP_SESSION_LOG_ORG_CAP_BYTES,
      global: MCP_SESSION_LOG_GLOBAL_CAP_BYTES
    });
    expect(await capsSent(false)).toEqual({
      org: MCP_SESSION_LOG_GLOBAL_CAP_BYTES,
      global: MCP_SESSION_LOG_GLOBAL_CAP_BYTES
    });
  });

  test("counts the old rows a write trimmed as expired", async () => {
    vi.mocked(recordMcpSessionLogRowsDropped).mockClear();
    const { buffer } = build(async () => [1, 0, 7]);
    buffer.record(input());
    await settle();
    expect(recordMcpSessionLogRowsDropped).toHaveBeenCalledWith(McpSessionLogDropReason.Expired, 7);
  });

  test("never throws or rejects when Redis fails", async () => {
    const { buffer } = build(async () => {
      throw new Error("OOM command not allowed when used memory > 'maxmemory'");
    });
    expect(() => buffer.record(input())).not.toThrow();
    await settle();
  });

  test("sends a row over 16 KiB nowhere", () => {
    const { buffer, keyStore } = build(async () => [1, 0]);
    buffer.record(input({ path: `/${"a".repeat(16 * 1024)}` }));
    expect(keyStore.evalScript).not.toHaveBeenCalled();
  });

  test("drops rows past the writes one pod may have in flight", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { buffer, keyStore } = build(async () => {
      await held;
      return [1, 0];
    });

    for (let i = 0; i < MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT + 5; i += 1) buffer.record(input());
    expect(keyStore.evalScript).toHaveBeenCalledTimes(MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT);

    release();
    await settle();
    await settle();
    buffer.record(input());
    expect(keyStore.evalScript).toHaveBeenCalledTimes(MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT + 1);
  });
});
