import { EventType, TAuditLogServiceFactory, TCreateAuditLogDTO } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { ApprovalAuditAction } from "@app/services/approval-policy/approval-policy-enums";
import { TApprovalPolicyServiceFactory } from "@app/services/approval-policy/approval-policy-service";

import { TPamAccessRequestServiceFactory } from "./pam-access-request-service";

type TCreatedRequest = Awaited<ReturnType<TPamAccessRequestServiceFactory["createRequest"]>>;

export const auditPamAccessRequestCreated = async (
  {
    auditLogService,
    approvalPolicyService
  }: {
    auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
    approvalPolicyService: Pick<TApprovalPolicyServiceFactory, "buildAuditEvent">;
  },
  {
    auditLogInfo,
    orgId,
    projectId,
    actorId,
    result,
    duration,
    reason
  }: {
    auditLogInfo: Omit<TCreateAuditLogDTO, "event" | "orgId" | "projectId">;
    orgId: string;
    projectId: string;
    actorId: string;
    result: TCreatedRequest;
    duration: string;
    reason?: string;
  }
) => {
  await auditLogService.createAuditLog({
    ...auditLogInfo,
    orgId,
    projectId,
    event: {
      type: EventType.PAM_ACCESS_REQUEST_CREATE,
      metadata: {
        requestId: result.request.id,
        accountId: result.accountId,
        accountName: result.accountName,
        folderId: result.folderId,
        folderName: result.folderName ?? undefined,
        requesterName: result.request.requesterName,
        requesterEmail: result.request.requesterEmail,
        duration,
        accessType: result.accessType,
        reason
      }
    }
  });

  if (!result.request.autoApprovedAt) return;
  const autoApprovedEvent = await approvalPolicyService.buildAuditEvent({
    action: ApprovalAuditAction.RequestAutoApproved,
    request: result.request,
    actorId
  });
  if (autoApprovedEvent) {
    await auditLogService.createAuditLog({
      ...auditLogInfo,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      orgId,
      projectId,
      event: autoApprovedEvent
    });
  }
};
