import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  AuditLogEventClass,
  EventType,
  getAuditLogEventClass,
  UserAgentType
} from "@app/domains/platform/audit-log/ce/module";
import { PlanFeature, type TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { ActorType } from "@app/lib/auth/actor-types";

import type { TAuditLogFilterResolver, TMetadataScope, TProjectAuditLogView } from "../../../ce/services/dependencies";
import { AuditLogFilter } from "../../models/audit-log-filter";
import { AuditLogMatchCount, type TAuditLogMatchCountRecord } from "../../models/audit-log-match-count";
import type { TAuditLogRead, TAuditLogReader } from "../dependencies";
import { findAuditLogs } from "../helpers/find-audit-logs";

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

export type TAuditLogQueryService = {
  // Newest first. Throws when the actor may not read the logs or the org's plan has no audit logs.
  listAuditLogs(input: {
    actor: TActorContext;
    filter: TAuditLogReadFilter & { limit: number; offset?: number };
  }): Promise<TAuditLogListItem[]>;
  // Counts up to AuditLogMatchCount.CAP; past it, the cap and truncated.
  countAuditLogs(input: { actor: TActorContext; filter: TAuditLogReadFilter }): Promise<TAuditLogMatchCountRecord>;
};

const LIST_PLAN_REFUSAL = "Failed to list audit logs due to plan restriction. Upgrade your plan to view audit logs.";
const COUNT_PLAN_REFUSAL = "Failed to count audit logs due to plan restriction. Upgrade your plan to view audit logs.";

export class AuditLogQueryService implements TAuditLogQueryService {
  constructor(
    private readonly reader: TAuditLogReader,
    private readonly projectsService: Pick<TProjectsService, "findProject" | "findProjectLabelsIncludingDeleted">,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    // Keyed by project type. Read on every call, so a product may register its view after this is built.
    private readonly projectViews: ReadonlyMap<string, TProjectAuditLogView>,
    private readonly standardProjectView: TProjectAuditLogView,
    private readonly certificateFilterResolver: TAuditLogFilterResolver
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

    const logs = await findAuditLogs(this.reader, this.projectsService, read, {
      limit: filter.limit,
      offset: filter.offset ?? 0
    });
    return logs.map(({ eventType, eventMetadata, actor: actorType, actorMetadata, ...log }) => ({
      ...log,
      updatedAt: log.createdAt,
      event: { type: eventType, class: getAuditLogEventClass(eventType), metadata: eventMetadata },
      actor: { type: actorType, metadata: actorMetadata }
    }));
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
    return AuditLogMatchCount.fromMatched(await this.reader.countMatches(read, AuditLogMatchCount.READ_LIMIT)).toJSON();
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
      const view = await this.projectViewOf(projectId);
      const viewScope = await view.resolveScope({ actor, projectId });
      if (viewScope) scopes.push(viewScope);
    } else {
      const permission = await this.orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs });
    }

    const plan = await this.licenseService.getPlan(actor.org.id);
    plan.assert(PlanFeature.AuditLogs, planRefusal);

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

  // A project that doesn't exist gets the standard view, whose permission check refuses it as it always has.
  private async projectViewOf(projectId: string): Promise<TProjectAuditLogView> {
    const project = await this.projectsService.findProject(projectId);
    return (project && this.projectViews.get(project.type)) || this.standardProjectView;
  }
}
