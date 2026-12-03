import { TActorContext } from "@app/domains/lib/actor-context";
import {
  EventType,
  type TAuditLogRecorderService,
  type TRecordAuditLogInput
} from "@app/domains/platform/audit-log/ce/module";

import type { TGithubOrgSyncReport } from "../../services/github-org-sync/service";

const AUDIT_LOG_CONCURRENCY = 25;

export type TGithubOrgSyncTrigger = "login" | "manual";

// The request's own actor, address and agent, when the actor context is not the request's.
export type TGithubOrgSyncAuditSource = Pick<
  TRecordAuditLogInput,
  "actor" | "ipAddress" | "userAgent" | "userAgentType"
>;

// One group member add or remove event per change a sync made, recorded in batches.
export const recordGithubOrgSyncAudits = async (
  auditLogRecorderService: Pick<TAuditLogRecorderService, "record">,
  actor: TActorContext,
  {
    report,
    syncTrigger,
    source = {}
  }: { report: TGithubOrgSyncReport | null; syncTrigger: TGithubOrgSyncTrigger; source?: TGithubOrgSyncAuditSource }
) => {
  if (!report) return;
  const { githubOrgName, changes } = report;
  for (let offset = 0; offset < changes.length; offset += AUDIT_LOG_CONCURRENCY) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      changes.slice(offset, offset + AUDIT_LOG_CONCURRENCY).map((change) => {
        const metadata = {
          groupId: change.groupId,
          groupName: change.groupName,
          userId: change.userId,
          username: change.username,
          source: "github-org-sync" as const,
          githubOrgName,
          syncTrigger
        };
        return auditLogRecorderService.record(actor, {
          ...source,
          event:
            change.action === "add"
              ? { type: EventType.ADD_USER_TO_GROUP, metadata }
              : { type: EventType.REMOVE_USER_FROM_GROUP, metadata }
        });
      })
    );
  }
};
