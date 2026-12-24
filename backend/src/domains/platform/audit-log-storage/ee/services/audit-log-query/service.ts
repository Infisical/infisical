import { Readable } from "node:stream";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { DependencyTimeoutError } from "@app/domains/lib/errors";
import {
  AuditLogEventClass,
  EventType,
  getAuditLogEventClass,
  UserAgentType
} from "@app/domains/platform/audit-log-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAuditLogsActions,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { ActorType } from "@app/lib/auth/actor-types";

import type { TAuditLogFilterResolver, TMetadataScope, TProjectAuditLogScope } from "../../../ce/services/dependencies";
import { AuditLogExport, type AuditLogExportFormat } from "../../models/audit-log-export";
import { AuditLogFilter } from "../../models/audit-log-filter";
import { AuditLogMatchCount, type TAuditLogMatchCountRecord } from "../../models/audit-log-match-count";
import type {
  TAuditLogBatches,
  TAuditLogExportFile,
  TAuditLogExportFiles,
  TAuditLogRead,
  TAuditLogReader,
  TAuditLogView
} from "../dependencies";
import { assertOrgAuditLogPermission, assertPlanIncludesAuditLogs } from "../helpers/audit-log-access";
import { findAuditLogs, nameClickHouseLogProjects } from "../helpers/find-audit-logs";

export type TAuditLogReadFilter = {
  startDate: string;
  endDate: string;
  // Omit for every project of the org.
  projectId?: string;
  eventType?: EventType[];
  eventClass?: AuditLogEventClass[];
  userAgentType?: UserAgentType;
  actorType?: ActorType;
  // The actor's own id (a user id, an identity id), matched in the log's actor metadata.
  auditLogActorId?: string;
  eventMetadata?: Record<string, string>;
  environment?: string;
  secretPath?: string;
  secretKey?: string;
  // A certificate's id, serial number, thumbprint or common name.
  certificate?: string;
};

export type TAuditLogListItem = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt?: Date | null;
  orgId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  userAgentType?: string | null;
  event: { type: string; class: AuditLogEventClass; metadata: unknown };
  actor: { type: string; metadata: unknown };
};

export type TAuditLogExportResult = {
  stream: Readable;
  contentType: string;
  filename: string;
  exportedCount: number;
  // More than AuditLogExport.MAX_ROWS logs matched, so the file holds only the newest.
  truncated: boolean;
};

export type TAuditLogQueryService = {
  // Newest first. Throws when the actor may not read the logs or the org's plan has no audit logs.
  listAuditLogs(input: {
    actor: TActorContext;
    filter: TAuditLogReadFilter & { limit: number; offset?: number };
  }): Promise<TAuditLogListItem[]>;
  // Counts up to AuditLogMatchCount.CAP; past it, the cap and truncated.
  countAuditLogs(input: { actor: TActorContext; filter: TAuditLogReadFilter }): Promise<TAuditLogMatchCountRecord>;
  // The newest AuditLogExport.MAX_ROWS matching logs as a file, written in full before it is returned. An empty
  // stream once `signal` aborts. Throws DependencyTimeoutError past AuditLogExport.DEADLINE_MS.
  exportAuditLogs(input: {
    actor: TActorContext;
    filter: TAuditLogReadFilter;
    format: AuditLogExportFormat;
    signal?: AbortSignal;
  }): Promise<TAuditLogExportResult>;
};

const LIST_PLAN_REFUSAL = "Failed to list audit logs due to plan restriction. Upgrade your plan to view audit logs.";
const COUNT_PLAN_REFUSAL = "Failed to count audit logs due to plan restriction. Upgrade your plan to view audit logs.";
const EXPORT_PLAN_REFUSAL =
  "Failed to export audit logs due to plan restriction. Upgrade your plan to export audit logs.";

const toListItem = ({ eventType, eventMetadata, actor, actorMetadata, ...log }: TAuditLogView): TAuditLogListItem => ({
  ...log,
  updatedAt: log.createdAt,
  event: { type: eventType, class: getAuditLogEventClass(eventType), metadata: eventMetadata },
  actor: { type: actor, metadata: actorMetadata }
});

const startDeadline = (ms: number) => {
  const deadline = Date.now() + ms;
  const remainingMs = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new DependencyTimeoutError({ message: AuditLogExport.TIMEOUT_MESSAGE });
    return remaining;
  };
  // A read that ignores its own timeout still can't run past the deadline.
  const within = async <T>(promise: Promise<T>): Promise<T> => {
    const remaining = remainingMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new DependencyTimeoutError({ message: AuditLogExport.TIMEOUT_MESSAGE })),
            remaining
          );
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return { remainingMs, within };
};

export class AuditLogQueryService implements TAuditLogQueryService {
  constructor(
    private readonly auditLogReader: TAuditLogReader,
    private readonly projectsService: TProjectsService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    // Keyed by project type.
    private readonly projectScopes: ReadonlyMap<string, TProjectAuditLogScope>,
    private readonly standardProjectAuditLogScopeService: TProjectAuditLogScope,
    private readonly certificateFilterResolver: TAuditLogFilterResolver,
    private readonly exportFiles: TAuditLogExportFiles
  ) {}

  async listAuditLogs({
    actor,
    filter
  }: {
    actor: TActorContext;
    filter: TAuditLogReadFilter & { limit: number; offset?: number };
  }): Promise<TAuditLogListItem[]> {
    const read = await this.prepareRead(actor, filter, LIST_PLAN_REFUSAL);
    if (!read) return [];

    const logs = await findAuditLogs(this.auditLogReader, this.projectsService, read, {
      limit: filter.limit,
      offset: filter.offset ?? 0
    });
    return logs.map(toListItem);
  }

  async countAuditLogs({
    actor,
    filter
  }: {
    actor: TActorContext;
    filter: TAuditLogReadFilter;
  }): Promise<TAuditLogMatchCountRecord> {
    const read = await this.prepareRead(actor, filter, COUNT_PLAN_REFUSAL);
    if (!read) return AuditLogMatchCount.NONE.toJSON();
    return AuditLogMatchCount.fromMatched(
      await this.auditLogReader.countMatches(read, AuditLogMatchCount.READ_LIMIT)
    ).toJSON();
  }

  async exportAuditLogs({
    actor,
    filter,
    format,
    signal
  }: {
    actor: TActorContext;
    filter: TAuditLogReadFilter;
    format: AuditLogExportFormat;
    signal?: AbortSignal;
  }): Promise<TAuditLogExportResult> {
    const deadline = startDeadline(AuditLogExport.DEADLINE_MS);
    const formatter = AuditLogExport.formatterOf(format);
    const resultOf = (stream: Readable, exportedCount = 0, truncated = false): TAuditLogExportResult => ({
      stream,
      contentType: formatter.contentType,
      filename: AuditLogExport.filenameOf(format),
      exportedCount,
      truncated
    });
    const emptyFile = () => resultOf(Readable.from([formatter.header() + formatter.footer(0)]));
    const aborted = () => resultOf(Readable.from([]));

    if (signal?.aborted) return aborted();
    const read = await deadline.within(this.prepareRead(actor, filter, EXPORT_PLAN_REFUSAL));
    if (signal?.aborted) return aborted();
    deadline.remainingMs();
    if (!read) return emptyFile();

    const batches = this.auditLogReader.openBatches(read);
    const projectNames = new Map<string, string | null>();
    let file: TAuditLogExportFile | null = null;
    let exportedCount = 0;
    let truncated = false;
    try {
      for (;;) {
        // The last batch reads one past the cap, which tells a file cut at the cap from one that holds every match.
        const remaining = AuditLogExport.MAX_ROWS - exportedCount;
        const isFinalBatch = remaining <= AuditLogExport.BATCH_SIZE;
        const limit = isFinalBatch ? remaining + 1 : AuditLogExport.BATCH_SIZE;
        // eslint-disable-next-line no-await-in-loop
        const logs = await deadline.within(this.readBatch(batches, limit, deadline.remainingMs(), projectNames));
        if (signal?.aborted) {
          // eslint-disable-next-line no-await-in-loop
          await file?.discard();
          return aborted();
        }
        deadline.remainingMs();
        if (logs.length === 0) break;

        if (!file) {
          // eslint-disable-next-line no-await-in-loop
          file = await this.exportFiles.create(formatter.fileExtension);
          // eslint-disable-next-line no-await-in-loop
          await file.write(formatter.header());
        }
        truncated = isFinalBatch && logs.length > remaining;
        const rows = truncated ? logs.slice(0, remaining) : logs;
        const firstIndex = exportedCount;
        const chunk = rows.map((log, index) => formatter.formatRow(toListItem(log), firstIndex + index)).join("");
        exportedCount += rows.length;
        // eslint-disable-next-line no-await-in-loop
        await file.write(chunk);
        if (truncated || logs.length < limit) break;
      }
      if (!file) return emptyFile();

      const footer = formatter.footer(exportedCount);
      if (footer) await file.write(footer);
      deadline.remainingMs();
      return resultOf(await file.openForReading(), exportedCount, truncated);
    } catch (error) {
      await file?.discard();
      throw error;
    }
  }

  private async readBatch(
    batches: TAuditLogBatches,
    limit: number,
    timeoutMs: number,
    projectNames: Map<string, string | null>
  ): Promise<TAuditLogView[]> {
    return nameClickHouseLogProjects(
      this.auditLogReader,
      this.projectsService,
      await batches.next(limit, timeoutMs),
      projectNames
    );
  }

  // Null when the event classes asked for match none of the event types asked for, so the read is empty.
  private async prepareRead(
    actor: TActorContext,
    filter: TAuditLogReadFilter,
    planRefusal: string
  ): Promise<TAuditLogRead | null> {
    const scopes: TMetadataScope[] = [];
    const { projectId } = filter;
    if (projectId) {
      const projectScope = await this.projectScopeOf(projectId);
      const metadataScope = await projectScope.resolveScope({ actor, projectId });
      if (metadataScope) scopes.push(metadataScope);
    } else {
      await assertOrgAuditLogPermission(this.orgPermissionService, actor, OrgPermissionAuditLogsActions.Read);
    }

    await assertPlanIncludesAuditLogs(this.licenseService, actor.org.id, planRefusal);

    const auditLogFilter = AuditLogFilter.create({
      orgId: actor.org.id,
      projectId,
      startDate: filter.startDate,
      endDate: filter.endDate,
      eventTypes: filter.eventType,
      eventClasses: filter.eventClass,
      userAgentType: filter.userAgentType,
      actorType: filter.actorType,
      actorId: filter.auditLogActorId,
      eventMetadata: filter.eventMetadata,
      environment: filter.environment,
      secretPath: filter.secretPath,
      secretKey: filter.secretKey
    });
    if (auditLogFilter.matchesNothing) return null;

    if (filter.certificate) {
      scopes.push(
        await this.certificateFilterResolver.resolve({
          orgId: actor.org.id,
          projectId,
          value: filter.certificate
        })
      );
    }
    return { filter: auditLogFilter, scopes };
  }

  // A project that doesn't exist gets the standard scope, whose permission check refuses it.
  private async projectScopeOf(projectId: string): Promise<TProjectAuditLogScope> {
    const project = await this.projectsService.findProject(projectId);
    return (project && this.projectScopes.get(project.type)) || this.standardProjectAuditLogScopeService;
  }
}
