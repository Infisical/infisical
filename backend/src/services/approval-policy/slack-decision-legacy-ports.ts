import type { TApprovalSlackDecisionLegacyPorts } from "@app/domains/platform/approvals/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { Event, TAuditLogServiceFactory, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

// Declared exception: a decision from a Slack DM is audited through the legacy writer, which records no IP address
// (the domain recorder would take Slack's from the request), and acts through the top level's actor contexts, which
// carry the audit configuration. Approvals reaches both only through these ports.
export const buildSlackDecisionLegacyPorts = ({
  actorContextService,
  auditLogService
}: {
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
}): TApprovalSlackDecisionLegacyPorts => ({
  actorContextService,
  recordReviewAuditLog: ({ orgId, projectId, user, event }) =>
    auditLogService.createAuditLog({
      actor: {
        type: ActorType.USER,
        metadata: { userId: user.id, email: user.email, username: user.username }
      },
      userAgent: "Slack",
      userAgentType: UserAgentType.SLACK,
      orgId,
      projectId,
      event: event as Event
    })
});
