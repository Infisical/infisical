import type { TTransaction } from "@app/domains/lib/transactions";
import type { TApprovalGrantSpec, TApprovalGrantView, TApprovalReads } from "@app/domains/platform/approvals/ce/module";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  TSecretsChatNotificationService,
  TSecretsPermissionService
} from "@app/domains/secrets-manager/secrets/ce/module";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TActorInput } from "@app/lib/types";
import { TQueueServiceFactory } from "@app/queue";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TApprovalPolicyDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import {
  TApprovalRequestApprovalsDALFactory,
  TApprovalRequestDALFactory,
  TApprovalRequestGrantsDALFactory,
  TApprovalRequestStepEligibleApproversDALFactory,
  TApprovalRequestStepsDALFactory
} from "@app/services/approval-policy/approval-request-dal";
import { TSecretAccessApprovalGlobalResource } from "@app/services/approval-policy/secret-access/secret-access-policy-factory";
import { TDelegatedApprovalServiceFactory } from "@app/services/delegated-approval/delegated-approval-service";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSmtpService } from "@app/services/smtp/smtp-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TSecretAccessApprovalPolicyDALFactory } from "../access-approval-policy/access-approval-policy-dal";
import { TSecretAccessApprovalRequestDALFactory } from "./access-approval-request-dal";

export enum ApprovalStatus {
  PENDING = "pending",
  APPROVED = "approved",
  REJECTED = "rejected",
  REVOKED = "revoked"
}

export type TVerifyPermission = {
  permissions: unknown;
};

export type TGetAccessRequestCountDTO = {
  projectSlug: string;
  policyId?: string;
} & TActorInput;

export type TReviewAccessRequestDTO = {
  requestId: string;
  status: ApprovalStatus;
  envName?: string;
  bypassReason?: string;
} & TActorInput;

export type TCreateAccessApprovalRequestDTO = {
  projectSlug: string;
  permissions: unknown;
  isTemporary: boolean;
  temporaryRange?: string;
  note?: string;
} & TActorInput;

export type TRevokeAccessRequestDTO = {
  requestId: string;
} & TActorInput;

export type TRetryDelegatedApprovalDispatchDTO = {
  requestId: string;
} & TActorInput;

export type TCancelAccessRequestDTO = {
  requestId: string;
} & TActorInput;

export type TListApprovalRequestsDTO = {
  projectSlug: string;
  authorUserId?: string;
  envSlug?: string;
} & TActorInput;

export type TNotifyDelegatedDecisionDTO = {
  requestId: string;
};

// Writes the grant for a request the caller approved inside its own transaction, which already holds the request's
// row lock. The type's prepareGrant runs before that transaction and its afterGrantIssued after the commit.
export type TApprovalGrantIssuer = {
  within(tx: TTransaction): {
    issueGrant(
      request: { id: string },
      spec: TApprovalGrantSpec,
      breakGlass: { bypassReason: string } | null
    ): Promise<TApprovalGrantView>;
  };
};

export type TSecretAccessApprovalRequestServiceFactoryDep = {
  licenseService: TLicenseService;
  projectDAL: Pick<TProjectDALFactory, "findById" | "findProjectBySlug" | "checkProjectUpgradeStatus">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "find" | "findOne">;
  secretsPermissionService: TSecretsPermissionService;
  userDAL: Pick<TUserDALFactory, "find" | "findById">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find" | "findGroupMembershipsByUserIdInOrg">;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "create" | "transaction" | "findByIdForUpdate" | "updateById">;
  approvalRequestStepsDAL: Pick<TApprovalRequestStepsDALFactory, "create" | "find" | "updateById">;
  approvalRequestStepEligibleApproversDAL: Pick<TApprovalRequestStepEligibleApproversDALFactory, "create" | "find">;
  approvalRequestApprovalsDAL: Pick<TApprovalRequestApprovalsDALFactory, "create" | "find">;
  approvalRequestGrantsDAL: Pick<TApprovalRequestGrantsDALFactory, "updateById" | "findByIdForUpdate">;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  secretAccessApprovalPolicyDAL: Pick<TSecretAccessApprovalPolicyDALFactory, "findSecretAccessPolicies">;
  approvalPolicyDAL: Pick<TApprovalPolicyDALFactory, "findByIdForShare" | "findStepsByPolicyId">;
  secretAccessApprovalRequestDAL: Pick<
    TSecretAccessApprovalRequestDALFactory,
    | "findSecretAccessRequestById"
    | "findSecretAccessRequests"
    | "findPendingRequests"
    | "findGrantsByRequestIds"
    | "findPrivilegesByGrantIds"
    | "findApprovalsByRequestIds"
    | "findGroupMembers"
    | "findUsersByIds"
    | "findOrgMembershipActivity"
  >;
  delegatedApprovalService: Pick<
    TDelegatedApprovalServiceFactory,
    "getPolicyByPolicyId" | "createRequest" | "getRequestByRequestId" | "getRequestsByRequestIds" | "retryDispatch"
  >;
  smtpService: Pick<TSmtpService, "sendMail">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  secretsChatNotificationService: TSecretsChatNotificationService;
  queueService: Pick<TQueueServiceFactory, "queue">;
  secretAccessApprovalGlobalResource: Pick<
    TSecretAccessApprovalGlobalResource,
    "canAccess" | "validateConstraints" | "prepareGrant" | "afterGrantIssued" | "matchPolicy"
  >;
  approvalReads: TApprovalReads;
  approvalGrantIssuer: TApprovalGrantIssuer;
};
