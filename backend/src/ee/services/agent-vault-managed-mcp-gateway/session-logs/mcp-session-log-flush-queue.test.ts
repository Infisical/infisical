import { beforeEach, describe, expect, test, vi } from "vitest";

import { managedMcpSessionLogFlushQueueFactory } from "./mcp-session-log-flush-queue";

const state = vi.hoisted(() => ({ managedOnInstance: true }));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isSecondaryInstance: false }) }));
vi.mock("../../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns", () => ({
  isManagedMcpGateway: () => true,
  isManagedMcpGatewayOnInstance: () => state.managedOnInstance
}));

const TARGET = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  orgId: "22222222-2222-4222-8222-222222222222",
  proxyId: "33333333-3333-4333-8333-333333333333"
};

const build = () => {
  const start = vi.fn();
  const register = vi.fn();
  const evalScript = vi.fn(async () => 0);
  const findOne = vi.fn();
  const findByIdOnPrimary = vi.fn(async () => undefined);
  const flushQueue = managedMcpSessionLogFlushQueueFactory({
    keyStore: { evalScript } as never,
    queueService: { start, queue: vi.fn() },
    cronJob: { register },
    agentVaultProxyDAL: {
      findByIdWithOrg: vi.fn(async () => ({
        id: TARGET.proxyId,
        projectId: "project-1",
        orgId: TARGET.orgId,
        type: "mcp-gateway",
        hosting: "managed"
      }))
    } as never,
    agentVaultSessionDAL: { findOne, findByIdOnPrimary } as never,
    agentVaultSessionLogConfigDAL: {} as never,
    agentVaultSessionStatsDAL: {} as never,
    agentVaultLlmUsageDAL: {} as never,
    licenseService: {} as never,
    kmsDataKeyService: {} as never,
    objectStorage: {} as never,
    telemetryService: { sendPostHogEvents: vi.fn() }
  });
  return { flushQueue, start, register, findOne, findByIdOnPrimary };
};

describe("managed MCP gateway session log uploads", () => {
  beforeEach(() => {
    state.managedOnInstance = true;
  });

  test("starts no worker and no sweep when the instance doesn't serve the managed MCP gateway", () => {
    state.managedOnInstance = false;
    const off = build();
    off.flushQueue.init();
    expect(off.start).not.toHaveBeenCalled();
    expect(off.register).not.toHaveBeenCalled();

    state.managedOnInstance = true;
    const on = build();
    on.flushQueue.init();
    expect(on.start).toHaveBeenCalledTimes(1);
    expect(on.register).toHaveBeenCalledTimes(1);
  });

  test("looks the session up on the primary, where a session made a moment ago already is", async () => {
    const { flushQueue, findOne, findByIdOnPrimary } = build();
    await flushQueue.flushSession(TARGET);
    expect(findByIdOnPrimary).toHaveBeenCalledWith(TARGET.sessionId, "project-1");
    expect(findOne).not.toHaveBeenCalled();
  });
});
