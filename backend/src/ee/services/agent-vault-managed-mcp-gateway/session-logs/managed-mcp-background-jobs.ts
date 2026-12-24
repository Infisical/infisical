import { managedMcpUsageReportFactory } from "../usage/managed-mcp-usage";
import { managedMcpSessionLogFlushQueueFactory } from "./mcp-session-log-flush-queue";

type TStartManagedMcpBackgroundJobsDep = Parameters<typeof managedMcpSessionLogFlushQueueFactory>[0] &
  Parameters<typeof managedMcpUsageReportFactory>[0];

// Every pod registers both crons and starts the flush queue; only general-workers pods run them.
export const startManagedMcpBackgroundJobs = ({
  agentVaultUsageService,
  agentVaultFreeUsageNotice,
  ...sessionLogDeps
}: TStartManagedMcpBackgroundJobsDep) => {
  const sessionLogFlushQueue = managedMcpSessionLogFlushQueueFactory(sessionLogDeps);
  const usageReport = managedMcpUsageReportFactory({
    keyStore: sessionLogDeps.keyStore,
    queueService: sessionLogDeps.queueService,
    cronJob: sessionLogDeps.cronJob,
    agentVaultUsageService,
    agentVaultFreeUsageNotice
  });
  sessionLogFlushQueue.init();
  usageReport.init();
  return { sessionLogFlushQueue, usageReport };
};
