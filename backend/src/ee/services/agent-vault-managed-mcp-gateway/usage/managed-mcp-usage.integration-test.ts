import { TAgentVaultUsageService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { setupRedis } from "@app/domains/lib/testing/integration";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { QueueJobs, QueueName } from "@app/queue";

import { managedMcpUsageFactory, managedMcpUsageReportFactory, toUsageReportId } from "./managed-mcp-usage";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";

const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("timed out");
};

describe("managed MCP gateway usage", () => {
  const redis = setupRedis();

  afterEach(() => {
    vi.useRealTimers();
  });

  const build = async (recordProxyUsage: TAgentVaultUsageService["recordProxyUsage"] = vi.fn(async () => [])) => {
    const keyStore = (await redis.newKeyStore()) as TKeyStoreFactory;
    const notify = vi.fn(async () => {});
    const usage = managedMcpUsageFactory({ keyStore });
    const jobs: { orgId: string; minute: number }[] = [];
    const queue = vi.fn(async (_name: unknown, _job: unknown, payload: unknown) => {
      jobs.push(payload as { orgId: string; minute: number });
    });
    const usageReport = managedMcpUsageReportFactory({
      keyStore,
      queueService: { start: vi.fn(), queue: queue as never },
      cronJob: { register: vi.fn() },
      agentVaultUsageService: { recordProxyUsage },
      agentVaultFreeUsageNotice: { notify }
    });
    // One cron run, then the worker: every queued job, a failing one left for the next run as the queue leaves it.
    const report = {
      report: async () => {
        await usageReport.enqueueReports();
        for (const job of jobs.splice(0)) {
          // eslint-disable-next-line no-await-in-loop
          await usageReport.reportOrgMinute(job).catch(() => {});
        }
      }
    };
    return { keyStore, usage, report, usageReport, queue, recordProxyUsage, notify };
  };

  test("reports each org's finished minute once, under an id derived from the org and minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:30.000Z"));
    const minute = Math.floor(Date.now() / 60_000);
    const { keyStore, usage, report, queue, recordProxyUsage, notify } = await build();

    usage.recordToolCall(ORG_A);
    usage.recordToolCall(ORG_A);
    usage.recordToolCall(ORG_B);
    const countKey = KeyStorePrefixes.AgentVaultManagedMcpUsageCount(minute, ORG_A);
    await waitFor(async () => (await keyStore.getItemPrimary(countKey)) === "2");
    expect(await keyStore.ttl(countKey)).toBeGreaterThan(7000);

    await report.report();
    expect(queue).not.toHaveBeenCalled();
    expect(recordProxyUsage).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2026-12-19T10:03:00.000Z"));
    await report.report();
    expect(queue).toHaveBeenCalledTimes(2);
    expect(queue).toHaveBeenCalledWith(
      QueueName.AgentVaultManagedMcpUsageReport,
      QueueJobs.AgentVaultManagedMcpUsageReport,
      { orgId: ORG_A, minute },
      expect.objectContaining({ deduplication: { id: `${ORG_A}-${minute}` } })
    );
    expect(recordProxyUsage).toHaveBeenCalledTimes(2);
    expect(recordProxyUsage).toHaveBeenCalledWith({
      orgId: ORG_A,
      reportId: toUsageReportId(ORG_A, minute),
      endedAt: new Date("2026-12-19T10:01:00.000Z"),
      brokered: 2
    });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(await keyStore.getItemPrimary(countKey)).toBeNull();

    await report.report();
    expect(queue).toHaveBeenCalledTimes(2);
    expect(recordProxyUsage).toHaveBeenCalledTimes(2);
  });

  test("a job for a minute another job already reported sends nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:30.000Z"));
    const minute = Math.floor(Date.now() / 60_000);
    const { keyStore, usage, usageReport, recordProxyUsage } = await build();

    usage.recordToolCall(ORG_A);
    const countKey = KeyStorePrefixes.AgentVaultManagedMcpUsageCount(minute, ORG_A);
    await waitFor(async () => (await keyStore.getItemPrimary(countKey)) === "1");

    await usageReport.reportOrgMinute({ orgId: ORG_A, minute });
    await usageReport.reportOrgMinute({ orgId: ORG_A, minute });
    expect(recordProxyUsage).toHaveBeenCalledTimes(1);
  });

  test("keeps a minute's count when reporting it fails, and reports it on the next run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:30.000Z"));
    const minute = Math.floor(Date.now() / 60_000);
    const recordProxyUsage = vi.fn().mockRejectedValueOnce(new Error("redis is down")).mockResolvedValue([]);
    const { keyStore, usage, report } = await build(recordProxyUsage);

    usage.recordToolCall(ORG_A);
    const countKey = KeyStorePrefixes.AgentVaultManagedMcpUsageCount(minute, ORG_A);
    await waitFor(async () => (await keyStore.getItemPrimary(countKey)) === "1");

    vi.setSystemTime(new Date("2026-12-19T10:03:00.000Z"));
    await report.report();
    expect(await keyStore.getItemPrimary(countKey)).toBe("1");

    await report.report();
    expect(recordProxyUsage).toHaveBeenLastCalledWith(expect.objectContaining({ brokered: 1 }));
    expect(await keyStore.getItemPrimary(countKey)).toBeNull();
  });

  test("never throws when Redis refuses the count", () => {
    const usage = managedMcpUsageFactory({
      keyStore: {
        evalScript: () => {
          throw new Error("evalScript is not supported by the in-memory key store");
        }
      }
    });
    expect(() => usage.recordToolCall(ORG_A)).not.toThrow();
  });
});
