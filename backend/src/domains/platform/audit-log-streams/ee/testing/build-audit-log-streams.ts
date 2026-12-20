import type { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAuditLogCore } from "@app/domains/platform/audit-log-core/ce/testing/build-audit-log-core";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";

import { StreamFlushDebounceCache } from "../data-access/stream-flush-debounce-cache";
import { LogProvider } from "../models/audit-log-stream";
import { AuditLogIngestionService } from "../services/audit-log-ingestion/service";
import { TAuditLogStreamsStores } from "../services/dependencies";
import { StreamDeliveryQueues, StreamFlushQueue } from "../services/helpers/stream-flush-queue";
import { StreamDeliveryService } from "../services/stream-delivery/service";
import { StreamEventService } from "../services/stream-events/service";
import { FakeAuditLogIngestionMetrics } from "./fake-audit-log-ingestion-metrics";
import { FakeAuditStreamActivityPolicy } from "./fake-audit-stream-activity-policy";
import { FakeLogStreamProviderClient } from "./fake-log-stream-provider-client";
import { FakeStreamCredentialCipher } from "./fake-stream-credential-cipher";
import { FakeStreamDeliveryMetrics } from "./fake-stream-delivery-metrics";
import { InMemoryAuditLogStreamStore } from "./in-memory-audit-log-stream-store";
import { InMemoryAuditLogWriter } from "./in-memory-audit-log-writer";
import { InMemoryStreamDeliveryStore } from "./in-memory-stream-delivery-store";

// The main database's stores in memory, with a runner that rolls them back together.
export const buildAuditLogStreamsStores = () => {
  const auditLogStreamStore = new InMemoryAuditLogStreamStore();
  const streamDeliveryStore = new InMemoryStreamDeliveryStore(auditLogStreamStore);
  const snapshotted = [auditLogStreamStore, streamDeliveryStore];
  const transactionRunner = new InMemoryTransactionRunner<TAuditLogStreamsStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({ auditLogStreamStore, streamDeliveryStore, locks })
  );
  return { auditLogStreamStore, streamDeliveryStore, transactionRunner };
};

// Recorded audit logs on their way to log streams, wired as the module wires them: ingestion stores each batch and
// hands it to the stream events, whose flush jobs wait on `queue` until `queue.drain()` delivers them to the fake
// provider clients.
export const buildAuditLogStreams = () => {
  const stores = buildAuditLogStreamsStores();
  const auditLog = buildAuditLogCore();
  const queue = new FakeQueue();
  const domainQueue = queue as unknown as TDomainQueue;
  const providerClients = Object.fromEntries(
    Object.values(LogProvider).map((provider) => [provider, new FakeLogStreamProviderClient(provider)])
  ) as Record<LogProvider, FakeLogStreamProviderClient>;
  const streamFlushQueue = new StreamFlushQueue(new StreamFlushDebounceCache(auditLog.keyStore), domainQueue);

  const streamEventService = new StreamEventService(
    stores.auditLogStreamStore,
    stores.transactionRunner,
    new FakeProjectsService(),
    streamFlushQueue
  );
  const streamDeliveryService = new StreamDeliveryService(
    stores.auditLogStreamStore,
    stores.streamDeliveryStore,
    stores.transactionRunner,
    providerClients,
    new FakeStreamCredentialCipher(),
    new FakeAuditStreamActivityPolicy(),
    new FakeEventEmitterService(),
    streamFlushQueue,
    new FakeStreamDeliveryMetrics()
  );
  const writer = new InMemoryAuditLogWriter();
  const auditLogIngestionService = new AuditLogIngestionService(
    auditLog.buffer,
    writer,
    [streamEventService],
    new FakeAuditLogIngestionMetrics()
  );
  domainQueue.start(StreamDeliveryQueues.flush, async (job) => streamDeliveryService.runFlushJob(job.data));

  return {
    ...stores,
    auditLogRecorderService: auditLog.auditLogRecorderService,
    auditLogIngestionService,
    streamEventService,
    streamDeliveryService,
    writer,
    providerClients,
    queue
  };
};
