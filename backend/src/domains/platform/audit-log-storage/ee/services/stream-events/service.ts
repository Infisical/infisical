import type { TAuditLogs } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { groupBy } from "@app/lib/fn";

import type { TSessionActivityOption, TStreamEventPayload } from "../../../ce/services/dependencies";
import { AuditLogStream } from "../../models/audit-log-stream";
import { StreamFilters } from "../../models/stream-filters";
import type {
  TAuditLogConsumer,
  TAuditLogStreamsStores,
  TAuditLogStreamStore,
  TNewStreamDelivery,
  TStreamFlushJob,
  TStreamRef
} from "../dependencies";
import { StreamFlushQueue } from "../helpers/stream-flush-queue";

// provider is what the stream's flush job needs, so a producer hands it back with each row.
export type TStreamActivityTarget = TStreamRef & TSessionActivityOption;

export type TStreamEventRow = TStreamRef & { payload: TStreamEventPayload };

// For producers that send events straight to streams (PAM session activity).
export type TStreamEventService = {
  // The org's streams that receive session activity, read from the primary so a stream just turned on is seen.
  listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]>;
  // Queues each payload for its stream. Idempotent on (stream, payload id).
  enqueueStreamEvents(rows: TStreamEventRow[]): Promise<void>;
};

// Fans stored audit logs and product events out to the org's streams, and wakes a flush for each stream that got
// rows. The outbox insert is idempotent on (stream, payload id), so a retried batch is safe.
export class StreamEventService implements TStreamEventService, TAuditLogConsumer {
  readonly name = "audit-log-stream-outbox";

  constructor(
    private readonly auditLogStreamStore: TAuditLogStreamStore,
    private readonly transactionRunner: TTransactionRunner<TAuditLogStreamsStores>,
    private readonly projectsService: TProjectsService,
    private readonly streamFlushQueue: StreamFlushQueue
  ) {}

  async deliver(auditLogs: TAuditLogs[]): Promise<void> {
    const logsByOrg = groupBy(
      auditLogs.filter((log) => log.orgId),
      (log) => log.orgId as string
    );
    const orgIds = Object.keys(logsByOrg);
    if (orgIds.length === 0) return;

    const streams = await this.auditLogStreamStore.listByOrgIds(orgIds);
    const projectTypeById = await this.findProjectTypes(streams, auditLogs);

    const deliveries: TNewStreamDelivery[] = [];
    const toFlush: TStreamFlushJob[] = [];
    for (const stream of streams) {
      const matching = (logsByOrg[stream.orgId] ?? []).filter((log) =>
        stream.filters.matches(StreamFilters.productOf(log, projectTypeById))
      );
      if (matching.length > 0) {
        deliveries.push(
          ...matching.map((log) => ({ streamId: stream.id, orgId: stream.orgId, payload: log as TStreamEventPayload }))
        );
        toFlush.push({ streamId: stream.id, orgId: stream.orgId, provider: stream.provider });
      }
    }
    if (deliveries.length === 0) return;

    await this.insert(deliveries);
    await this.wake(toFlush);
  }

  async listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]> {
    const streams = await this.auditLogStreamStore.listByOrg(orgId, { readFrom: ReadFrom.Primary });
    return streams
      .filter((stream) => stream.filters.receivesSessionActivity)
      .map((stream) => ({
        streamId: stream.id,
        orgId: stream.orgId,
        provider: stream.provider,
        includeOutput: Boolean(stream.filters.sessionActivity?.includeOutput)
      }));
  }

  async enqueueStreamEvents(rows: TStreamEventRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.insert(rows);
    const jobByStream = new Map(
      rows.map(({ streamId, orgId, provider }) => [streamId, { streamId, orgId, provider }] as const)
    );
    await this.wake([...jobByStream.values()]);
  }

  // Only when some stream filters by product: most don't, and the lookup costs a query. Includes projects scheduled
  // for deletion, since their logs were written while they were live.
  private async findProjectTypes(streams: AuditLogStream[], auditLogs: TAuditLogs[]): Promise<Map<string, string>> {
    if (!streams.some((stream) => stream.filters.hasProductFilter)) return new Map();
    const projectIds = [...new Set(auditLogs.flatMap((log) => (log.orgId && log.projectId ? [log.projectId] : [])))];
    if (projectIds.length === 0) return new Map();
    const projects = await this.projectsService.findProjectLabelsIncludingDeleted(projectIds);
    return new Map(projects.map((project) => [project.id, project.type]));
  }

  private insert(deliveries: TNewStreamDelivery[]): Promise<void> {
    return this.transactionRunner.run(({ stores }) => stores.streamDeliveryStore.insertMany(deliveries));
  }

  // A failed wake is not an error: the rows are stored, and the stale claim sweeper wakes overdue streams.
  private async wake(jobs: TStreamFlushJob[]): Promise<void> {
    await Promise.allSettled(jobs.map((job) => this.streamFlushQueue.wake(job)));
  }
}
