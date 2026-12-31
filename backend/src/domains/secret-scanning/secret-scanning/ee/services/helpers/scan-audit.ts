import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  EventType,
  type TAuditLogEvent,
  type TAuditLogRecorderService
} from "@app/domains/platform/audit-log-core/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import type { DataSource } from "../../models/data-source";
import type { TPullRequestCheckSkipStatus } from "../../models/providers/github/pull-request-check";
import type { TReopenedFinding } from "../../models/scan-match";
import {
  SecretScanningFindingStatus,
  type SecretScanningScanStatus,
  type SecretScanningScanType
} from "../../models/secret-scanning-enums";

type TAuditedResource = { id: string; name: string };

export const toScanClosedAuditEvent = ({
  dataSource,
  resource,
  scan,
  status,
  secretCount
}: {
  dataSource: Pick<DataSource, "id" | "name" | "type">;
  resource: TAuditedResource;
  scan: { id: string; type: SecretScanningScanType };
  status: SecretScanningScanStatus.Completed | SecretScanningScanStatus.Failed;
  secretCount?: number;
}): TAuditLogEvent => ({
  type: EventType.SECRET_SCANNING_DATA_SOURCE_SCAN,
  metadata: {
    dataSourceId: dataSource.id,
    dataSourceName: dataSource.name,
    dataSourceType: dataSource.type,
    resourceId: resource.id,
    resourceName: resource.name,
    scanId: scan.id,
    scanStatus: status,
    scanType: scan.type,
    ...(secretCount !== undefined && { numberOfSecretsDetected: secretCount })
  }
});

export const toFindingReopenedAuditEvent = (finding: TReopenedFinding, resource: TAuditedResource): TAuditLogEvent => ({
  type: EventType.SECRET_SCANNING_FINDING_UPDATE,
  metadata: {
    findingId: finding.id,
    findingRule: finding.rule,
    resourceId: resource.id,
    resourceName: resource.name,
    status: SecretScanningFindingStatus.Unresolved
  }
});

export const toFindingSkippedAuditEvent = ({
  finding,
  resource,
  findingResources,
  status,
  triageComment
}: {
  finding: { id: string; rule: string };
  resource: TAuditedResource;
  // Every resource the finding is in, not only the pull request's.
  findingResources: TAuditedResource[];
  status: TPullRequestCheckSkipStatus;
  triageComment: string;
}): TAuditLogEvent => ({
  type: EventType.SECRET_SCANNING_FINDING_UPDATE,
  metadata: {
    findingId: finding.id,
    findingRule: finding.rule,
    resourceId: resource.id,
    resourceName: resource.name,
    resources: findingResources.map(({ id, name }) => ({ id, name })),
    status,
    triageComment
  }
});

export type TScanAuditRecorder = {
  // As the platform. Never throws. Call it after the transaction that made the changes commits, so the log never shows
  // one that rolled back.
  record(projectId: string, events: TAuditLogEvent[]): Promise<void>;
};

export class ScanAuditRecorder implements TScanAuditRecorder {
  constructor(
    private readonly projectsService: Pick<TProjectsService, "findIncludingDeleted">,
    private readonly auditLogRecorderService: Pick<TAuditLogRecorderService, "record">,
    private readonly getSystemActor: (input: { orgId: string }) => Promise<TActorContext>
  ) {}

  async record(projectId: string, events: TAuditLogEvent[]): Promise<void> {
    if (!events.length) return;

    try {
      // A project scheduled for deletion still has its scans' logs recorded.
      const project = await this.projectsService.findIncludingDeleted(projectId);
      if (!project) {
        logger.error(`secret-scanning: skipped audit logs, project was deleted [projectId=${projectId}]`);
        return;
      }

      const actor = await this.getSystemActor({ orgId: project.orgId });
      await Promise.all(
        events.map((event) =>
          this.auditLogRecorderService.record(actor, {
            projectId,
            actor: { type: ActorType.PLATFORM, metadata: {} },
            event
          })
        )
      );
    } catch (error) {
      logger.error(error, `secret-scanning: failed to record audit logs [projectId=${projectId}]`);
    }
  }
}
