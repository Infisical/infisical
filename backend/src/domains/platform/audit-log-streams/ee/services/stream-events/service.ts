import type { TAuditLogs } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { groupBy } from "@app/lib/fn";

import type {
  TStreamActivityTarget,
  TStreamEventPayload,
  TStreamEventService
} from "../../../ce/services/dependencies";
import { AuditLogStream } from "../../models/audit-log-stream";
import { StreamFilters } from "../../models/stream-filters";
import type {
  TAuditLogConsumer,
  TAuditLogStreamsStores,
  TAuditLogStreamStore,
  TNewStreamDelivery
} from "../dependencies";
import { StreamFlushQueue } from "../helpers/stream-flush-queue";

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
    const streamsToFlush: AuditLogStream[] = [];
    for (const stream of streams) {
      const matching = (logsByOrg[stream.orgId] ?? []).filter((log) =>
        stream.filters.matches(StreamFilters.productOf(log, projectTypeById))
      );
      if (matching.length > 0) {
        deliveries.push(
          ...matching.map((log) => ({ streamId: stream.id, orgId: stream.orgId, payload: log as TStreamEventPayload }))
        );
        streamsToFlush.push(stream);
      }
    }
    if (deliveries.length === 0) return;

    await this.insert(deliveries);
    await this.wake(streamsToFlush);
  }

  async listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]> {
    const streams = await this.auditLogStreamStore.listByOrg(orgId, { readFrom: ReadFrom.Primary });
    return streams.flatMap((stream) => {
      const { sessionActivity } = stream.filters;
      return sessionActivity
        ? [{ streamId: stream.id, orgId: stream.orgId, includeOutput: Boolean(sessionActivity.includeOutput) }]
        : [];
    });
  }

  // The flush job carries the stream's provider, so the streams are read back from the primary, where the producer
  // just found them. A stream deleted meanwhile is not woken; its rows are pruned as orphans.
  async enqueueStreamEvents(rows: TNewStreamDelivery[]): Promise<void> {
    if (rows.length === 0) return;
    await this.insert(rows);

    const streamIdsByOrg = groupBy(rows, (row) => row.orgId);
    const streams = await Promise.all(
      Object.entries(streamIdsByOrg).map(([orgId, orgRows]) =>
        this.auditLogStreamStore.findManyInOrg(
          { orgId, ids: [...new Set(orgRows.map((row) => row.streamId))] },
          { readFrom: ReadFrom.Primary }
        )
      )
    );
    await this.wake(streams.flat());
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
  private async wake(streams: AuditLogStream[]): Promise<void> {
    await Promise.allSettled(
      streams.map((stream) =>
        this.streamFlushQueue.wake({ streamId: stream.id, orgId: stream.orgId, provider: stream.provider })
      )
    );
  }
}
