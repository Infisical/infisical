import {
  TAutoApprovalInputDetails,
  TAutoApprovalInputValue,
  TAutoApprovalOutcome
} from "../approvalPolicies/types";
import { OrderByDirection } from "../generic/types";
import { TSecretApprovalPolicy } from "../secretApproval/types";
import { SecretV3Raw } from "../secrets/types";
import { WsTag } from "../tags/types";

export enum ApprovalStatus {
  PENDING = "pending",
  APPROVED = "approved",
  REJECTED = "rejected",
  REVOKED = "revoked"
}

export enum CommitType {
  DELETE = "delete",
  UPDATE = "update",
  CREATE = "create",
  ADD = "add"
}

export enum SecretApprovalRequestOrderBy {
  Environment = "environment",
  SecretPath = "secretPath",
  Author = "author",
  CreatedAt = "createdAt"
}

export type TSecretApprovalSecChangeData = {
  id: string;
  secretKey: string;
  secretValue?: string;
  secretComment?: string;
  skipMultilineEncoding?: boolean | null;
  algorithm: "aes-256-gcm";
  keyEncoding: "utf8" | "base64";
  tags?: WsTag[];
  version: number;
};

export type TSecretApprovalSecChange = {
  id: string;
  version: number;
  secretKey: string;
  secretValue?: string;
  secretValueHidden?: boolean;
  secretComment?: string;
  isRotatedSecret?: boolean;
  isHoneyTokenSecret?: boolean;
  tags?: string[];
};

export type TSecretApprovalRequest = {
  id: string;
  isReplicated?: boolean;
  secretImportId?: string | null;
  slug: string;
  createdAt: string;
  updatedAt: string;
  committerUserId: string;
  reviewers: {
    userId: string;
    status: ApprovalStatus;
    comment: string;
    email: string;
    firstName: string;
    lastName: string;
    username: string;
    isOrgMembershipActive: boolean;
    createdAt: Date;
  }[];
  project: string;
  environment: string;
  folderId: string;
  secretPath: string;
  hasMerged: boolean;
  status: "open" | "close";
  // Set when the request was merged without satisfying the policy's required approvals.
  bypassReason?: string | null;
  // Commit message captured when changes are submitted through a point-in-time commit.
  // Not set for secret edits routed directly through an approval policy.
  commitMessage?: string | null;
  policy: Omit<TSecretApprovalPolicy, "approvers" | "bypassers"> & {
    approvers: {
      isOrgMembershipActive: boolean;
      userId: string;
      email: string;
      firstName: string;
      lastName: string;
      username: string;
    }[];
    bypassers: {
      userId: string;
      email: string;
      firstName: string;
      lastName: string;
      username: string;
    }[];
    isAutoApprovalInputRequired: boolean;
    autoApprovalInputsRequiredTogether: boolean;
  };
  statusChangedByUserId: string;
  statusChangedByUser?: {
    userId: string;
    email: string;
    firstName: string;
    lastName: string;
    username: string;
  };
  committerUser: {
    userId: string;
    email: string;
    firstName: string;
    lastName: string;
    username: string;
  } | null;
  committerIdentity: {
    identityId: string;
    name: string;
  } | null;
  autoApproval?: TAutoApprovalOutcome;
  autoApprovedAt?: string | null;
  canSubmitAutoApproval: boolean;
  hasFailedAutoApproval: boolean;
  autoApprovalInputs: TAutoApprovalInputDetails[];
  conflicts: Array<{ secretId: string; op: CommitType.UPDATE }>;
  commits: ({
    // if there is no secret means it was creation
    secretMetadata?: { key: string; value: string }[];
    secret?: { version: number };
    secretVersion: SecretV3Raw;
    // if there is no new version its for Delete
    op: CommitType;
  } & TSecretApprovalSecChangeData)[];
};

export type TSecretApprovalRequestCount = {
  open: number;
  closed: number;
};

export type TGetSecretApprovalRequestList = {
  projectId: string;
  environment?: string;
  status?: "open" | "close";
  committer?: string;
  limit?: number;
  offset?: number;
  search?: string;
  orderBy?: SecretApprovalRequestOrderBy;
  orderDirection?: OrderByDirection;
};

export type TGetSecretApprovalRequestCount = {
  projectId: string;
  policyId?: string;
};

export type TGetSecretApprovalRequestDetails = {
  id: string;
};

export type TUpdateSecretApprovalReviewStatusDTO = {
  status: ApprovalStatus;
  comment?: string;
  id: string;
  projectId: string;
};

export type TUpdateSecretApprovalRequestStatusDTO = {
  status: "open" | "close";
  id: string;
  projectId: string;
};

export type TSubmitSecretApprovalAutoApprovalDTO = {
  id: string;
  projectId: string;
  autoApprovalInputs: TAutoApprovalInputValue[];
};

export type TSubmitSecretApprovalAutoApprovalResponse = {
  autoApprovedAt: string | null;
};

export type TPerformSecretApprovalRequestMerge = {
  id: string;
  projectId: string;
  environment: string;
  secretPath: string;
  bypassReason?: string;
};

export enum BulkChangeRequestAction {
  Approve = "approve",
  Reject = "reject",
  Merge = "merge"
}

export type TBulkActOnSecretApprovalRequestsDTO = {
  projectId: string;
  action: BulkChangeRequestAction;
  comment?: string;
  requestIds: string[];
};

export type TBulkChangeRequestResult = {
  id: string;
  isSuccess: boolean;
  errorMessage?: string;
};
