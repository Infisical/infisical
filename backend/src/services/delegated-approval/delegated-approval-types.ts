import { TAppConnections, TDelegatedApprovalPolicies, TDelegatedApprovalRequests } from "@app/db/schemas";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import {
  TApprovalLifecycleService,
  TApprovalReads,
  TApprovalRequestView
} from "@app/domains/platform/approvals/ce/module";
import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";

import { DelegatedApprovalPolicyType, DelegatedApprovalRequestStatus } from "./delegated-approval-enums";
import { TDelegatedApprovalPolicyDALFactory } from "./delegated-approval-policy-dal";
import { TDelegatedApprovalRequestDALFactory } from "./delegated-approval-request-dal";
import { TDelegatedApprovalProviderDetails, TDelegatedApprovalRequestDetails } from "./delegated-approval-schemas";

export type TDelegatedApprovalListItem = {
  name: string;
  type: DelegatedApprovalPolicyType;
  connection: AppConnectionProvider;
};

export type TDelegatedApprovalPolicy = Omit<TDelegatedApprovalPolicies, "type"> & {
  type: DelegatedApprovalPolicyType;
};

export type { TDelegatedApprovalProviderDetails, TDelegatedApprovalRequestDetails };

export type TDelegatedApprovalRequest = Omit<TDelegatedApprovalRequests, "providerType" | "status" | "details"> & {
  providerType: DelegatedApprovalPolicyType;
  status: DelegatedApprovalRequestStatus;
  details: TDelegatedApprovalRequestDetails;
};

export type TValidateDelegatedApprovalConnectionDTO = {
  type: DelegatedApprovalPolicyType;
  connectionId: string;
  projectId: string;
};

export type TDelegatedApprovalPolicyInput = {
  type: DelegatedApprovalPolicyType;
  connectionId: string;
};

export type TCreateDelegatedApprovalPolicyDTO = TDelegatedApprovalPolicyInput & {
  policyId: string;
};

export type TUpdateDelegatedApprovalPolicyDTO = {
  policyId: string;
  type?: DelegatedApprovalPolicyType;
  connectionId?: string;
};

export type TCreateDelegatedApprovalRequestDTO = {
  approvalRequest: Pick<TApprovalRequestView, "id" | "type">;
  delegatedPolicy: Pick<TDelegatedApprovalPolicy, "type">;
};

export type TRetryDelegatedApprovalRequestDispatchDTO = {
  approvalRequest: { id: string; policyId?: string | null; status: string; expiresAt?: Date | null };
};

export type TLoadDelegatedApprovalContextDeps = {
  delegatedApprovalRequestDAL: Pick<TDelegatedApprovalRequestDALFactory, "findById" | "primaryNode">;
  approvalReads: Pick<TApprovalReads, "findRequest">;
  delegatedApprovalPolicyDAL: Pick<TDelegatedApprovalPolicyDALFactory, "findOne">;
};

export type TRequireDelegatedApprovalConnectionDTO<T extends Pick<TAppConnections, "orgId">> = {
  rawConnection: T | null | undefined;
  delegatedPolicy: Pick<TDelegatedApprovalPolicies, "type" | "connectionId">;
  organizationId: string;
};

export type TFailDelegatedApprovalRequestDeps = {
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">;
  delegatedApprovalRequestDAL: Pick<TDelegatedApprovalRequestDALFactory, "transaction" | "updateWithDetails">;
};

export type TFailDelegatedApprovalRequestDTO = {
  id: string;
  requestId: string;
  reason: string;
  closeAs?: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired;
};
