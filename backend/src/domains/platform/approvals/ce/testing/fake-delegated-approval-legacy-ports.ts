/* eslint-disable class-methods-use-this */
import { TAuditLogEvent } from "@app/domains/platform/audit-log/ce/module";

import { DelegatedApprovalDecision } from "../models/delegated-enums";
import { ApprovalPolicyType } from "../models/enums";
import {
  TApprovalRequestView,
  TDelegatedApprovalDispatchDetails,
  TDelegatedApprovalLegacyPorts
} from "../services/dependencies";

// The legacy pieces delegated approval reaches through ports. Every secret access request asks for the same
// permissions unless a test replaces buildDetails.
export class FakeDelegatedApprovalLegacyPorts implements TDelegatedApprovalLegacyPorts {
  readonly auditLogs: { orgId: string; projectId: string; event: TAuditLogEvent }[] = [];

  readonly notifications: { approvalRequestId: string; decision: DelegatedApprovalDecision }[] = [];

  buildDetails: (request: TApprovalRequestView) => TDelegatedApprovalDispatchDetails = () => ({
    policyType: ApprovalPolicyType.SecretAccess,
    environment: "dev",
    secretPath: "/",
    permissions: ["secrets: read"],
    isTemporary: false,
    temporaryRange: null
  });

  notify: (notification: { approvalRequestId: string; decision: DelegatedApprovalDecision }) => Promise<void> = async (
    notification
  ) => {
    this.notifications.push(notification);
  };

  readonly dispatchDetailsBuilders = {
    [ApprovalPolicyType.SecretAccess]: (request: TApprovalRequestView) => this.buildDetails(request)
  };

  readonly decisionNotifiers = {
    [ApprovalPolicyType.SecretAccess]: (notification: {
      approvalRequestId: string;
      decision: DelegatedApprovalDecision;
    }) => this.notify(notification)
  };

  recordPlatformAuditLog = async (input: { orgId: string; projectId: string; event: TAuditLogEvent }) => {
    this.auditLogs.push(input);
  };
}
