import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  ManagedMcpUsageDropReason,
  MANAGED_MCP_USAGE_MAX_WRITES_IN_FLIGHT,
  managedMcpUsageFactory,
  managedMcpUsageReportFactory
} from "./managed-mcp-usage";

const state = vi.hoisted(() => ({ managedOnInstance: true }));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isSecondaryInstance: false }) }));
vi.mock("../../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns", () => ({
  isManagedMcpGatewayOnInstance: () => state.managedOnInstance
}));

const ORG = "11111111-1111-4111-8111-111111111111";

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

describe("counting a managed MCP gateway tool call", () => {
  test("counts a write Redis refuses as dropped", async () => {
    const onDrop = vi.fn();
    const usage = managedMcpUsageFactory({
      keyStore: { evalScript: vi.fn().mockRejectedValue(new Error("READONLY")) },
      onDrop
    });
    usage.recordToolCall(ORG);
    await settle();
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(ManagedMcpUsageDropReason.RedisError);
  });

  test("counts calls past the writes one pod may have in flight as dropped, and none of the rest", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onDrop = vi.fn();
    const evalScript = vi.fn(async () => {
      await held;
      return 1;
    });
    const usage = managedMcpUsageFactory({ keyStore: { evalScript }, onDrop });

    for (let i = 0; i < MANAGED_MCP_USAGE_MAX_WRITES_IN_FLIGHT + 3; i += 1) usage.recordToolCall(ORG);
    await settle();
    expect(evalScript).toHaveBeenCalledTimes(MANAGED_MCP_USAGE_MAX_WRITES_IN_FLIGHT);
    expect(onDrop).toHaveBeenCalledTimes(3);
    expect(onDrop).toHaveBeenCalledWith(ManagedMcpUsageDropReason.PodBusy);

    release();
    await settle();
    await settle();
    usage.recordToolCall(ORG);
    await settle();
    expect(onDrop).toHaveBeenCalledTimes(3);
  });
});

describe("reporting managed MCP gateway usage", () => {
  const build = (orgsByCall: string[][] = []) => {
    const queue = vi.fn(async () => {});
    const start = vi.fn();
    const register = vi.fn();
    const evalScript = vi.fn(async () => orgsByCall.shift() ?? []);
    const recordProxyUsage = vi.fn(async () => []);
    const report = managedMcpUsageReportFactory({
      keyStore: { evalScript, getItemPrimary: vi.fn(async () => "3") },
      queueService: { start, queue: queue as never },
      cronJob: { register },
      agentVaultUsageService: { recordProxyUsage: recordProxyUsage as never },
      agentVaultFreeUsageNotice: { notify: vi.fn(async () => {}) }
    });
    return { report, queue, start, register, evalScript, recordProxyUsage };
  };

  beforeEach(() => {
    state.managedOnInstance = true;
  });

  test("the cron queues one deduplicated job per org and minute and reports nothing itself", async () => {
    const { report, queue, recordProxyUsage } = build([["org-a", "org-b"], ["org-a"]]);
    await report.enqueueReports();

    expect(recordProxyUsage).not.toHaveBeenCalled();
    expect(queue).toHaveBeenCalledTimes(3);
    const jobs = queue.mock.calls.map(
      (call) =>
        call as unknown as [string, string, { orgId: string; minute: number }, { deduplication: { id: string } }]
    );
    const ids = jobs.map(([, , payload, opts]) => {
      expect(opts.deduplication.id).toBe(`${payload.orgId}-${payload.minute}`);
      return opts.deduplication.id;
    });
    expect(new Set(ids).size).toBe(3);
    expect(jobs[1][2].minute).toBe(jobs[0][2].minute);
    expect(jobs[2][2].minute).toBe(jobs[0][2].minute + 1);
  });

  test("the worker reports its job's org and minute, and fails the job when the report fails", async () => {
    const { report, start, recordProxyUsage } = build();
    report.init();
    const handler = start.mock.calls[0][1] as (job: { data: { orgId: string; minute: number } }) => Promise<void>;

    await handler({ data: { orgId: ORG, minute: 29_000_000 } });
    expect(recordProxyUsage).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, brokered: 3 }));

    recordProxyUsage.mockRejectedValueOnce(new Error("license server is down"));
    await expect(handler({ data: { orgId: ORG, minute: 29_000_000 } })).rejects.toThrow("license server is down");
  });

  test("starts no worker and no cron when the instance doesn't serve the managed MCP gateway", () => {
    state.managedOnInstance = false;
    const off = build();
    off.report.init();
    expect(off.start).not.toHaveBeenCalled();
    expect(off.register).not.toHaveBeenCalled();

    state.managedOnInstance = true;
    const on = build();
    on.report.init();
    expect(on.start).toHaveBeenCalledTimes(1);
    expect(on.register).toHaveBeenCalledTimes(1);
  });
});
