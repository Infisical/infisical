import { Knex } from "knex";

import { TApprovalPolicies, TApprovalRequestGrants, TApprovalRequests } from "@app/db/schemas";
import { ApplicationApprovalPolicyPermissionActions } from "@app/domains/certificates/cert-manager/ce/module";
import { TActorContext } from "@app/domains/lib/actor-context";
import { TEventInput } from "@app/domains/platform/events/ce/module";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import type { ChatMessage } from "@app/domains/platform/workflow-integrations/ce/module";
import { Event } from "@app/ee/services/audit-log/audit-log-types";
import { TSecretChangeRequestData } from "@app/ee/services/secret-change-request/secret-change-request-types";
import { OrgServiceActor } from "@app/lib/types";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";
import { TPostHogEvent } from "@app/services/telemetry/telemetry-types";

import {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApproverType,
  EnforcementLevel
} from "./approval-policy-enums";
import {
  TAutoApprovalConfig,
  TAutoApprovalContext,
  TAutoApprovalEvidence,
  TAutoApprovalInputValue,
  TAutoApprovalOutcome,
  TAutoApprovalPolicyResponse
} from "./auto-approval/auto-approval-types";
import { TCertDeletionRequest, TCertDeletionRequestData } from "./cert-deletion/cert-deletion-policy-types";
import {
  TCertRequestPolicy,
  TCertRequestPolicyConditions,
  TCertRequestPolicyConstraints,
  TCertRequestPolicyInputs,
  TCertRequestRequest,
  TCertRequestRequestData
} from "./cert-request/cert-request-policy-types";
import { TCertRevocationRequest, TCertRevocationRequestData } from "./cert-revocation/cert-revocation-policy-types";
import {
  TCodeSigningPolicy,
  TCodeSigningPolicyConditions,
  TCodeSigningPolicyConstraints,
  TCodeSigningPolicyInputs,
  TCodeSigningRequest,
  TCodeSigningRequestData
} from "./code-signing/code-signing-policy-types";
import {
  TPamAccessPolicy,
  TPamAccessPolicyConditions,
  TPamAccessPolicyConstraints,
  TPamAccessPolicyInputs,
  TPamAccessRequest,
  TPamAccessRequestData
} from "./pam-access/pam-access-policy-types";
import {
  TCertificateActionPolicy,
  TCertificateActionPolicyConditions,
  TCertificateActionPolicyConstraints,
  TCertificateActionPolicyInputs
} from "./pki-approvers/certificate-action-policy-types";
import {
  TSecretAccessPolicy,
  TSecretAccessPolicyConditions,
  TSecretAccessPolicyConstraints,
  TSecretAccessPolicyInputs,
  TSecretAccessRequest,
  TSecretAccessRequestData
} from "./secret-access/secret-access-policy-types";
import { TApprovalSlackDirectMessage } from "./slack-direct-message/approval-slack-dm-fns";

export type TApprovalActor = Pick<OrgServiceActor, "id" | "type" | "authMethod" | "orgId">;

// Also carries the actor context the service's own permission checks need. req.actor is one; without a
// request, build one with toApprovalActorContext.
export type TApprovalActorContext = TApprovalActor & TActorContext;

export type TApprovalSubjectActor = Pick<TApprovalActor, "id" | "type">;

export type TApprovalPolicy =
  | TPamAccessPolicy
  | TCertRequestPolicy
  | TCertificateActionPolicy
  | TCodeSigningPolicy
  | TSecretAccessPolicy;
export type TApprovalPolicyInputs =
  | TPamAccessPolicyInputs
  | TCertRequestPolicyInputs
  | TCertificateActionPolicyInputs
  | TCodeSigningPolicyInputs
  | TSecretAccessPolicyInputs;
// What a caller of the policy match endpoint sends. Certificate types are named by profile there, and matched by ID.
export type TApprovalPolicyMatchQuery =
  | TPamAccessPolicyInputs
  | Omit<TCertRequestPolicyInputs, "profileId">
  | Omit<TCertificateActionPolicyInputs, "profileId">
  | TCodeSigningPolicyInputs
  | TSecretAccessPolicyInputs;
export type TApprovalPolicyConditions =
  | TPamAccessPolicyConditions
  | TCertRequestPolicyConditions
  | TCertificateActionPolicyConditions
  | TCodeSigningPolicyConditions
  | TSecretAccessPolicyConditions;
export type TApprovalPolicyConstraints =
  | TPamAccessPolicyConstraints
  | TCertRequestPolicyConstraints
  | TCertificateActionPolicyConstraints
  | TCodeSigningPolicyConstraints
  | TSecretAccessPolicyConstraints;

export type TApprovalRequest =
  | TPamAccessRequest
  | TCertRequestRequest
  | TCertRevocationRequest
  | TCertDeletionRequest
  | TCodeSigningRequest
  | TSecretAccessRequest;
export type TApprovalRequestData =
  | TPamAccessRequestData
  | TCertRequestRequestData
  | TCertRevocationRequestData
  | TCertDeletionRequestData
  | TCodeSigningRequestData
  | TSecretChangeRequestData
  | TSecretAccessRequestData;

// Bypass-affordance fields the service stamps onto every request response.
export type TBypassAffordances = {
  canBreakGlass: boolean;
  isBreakGlass: boolean;
  bypassReason: string | null;
};

export type TAutoApprovalAffordance = {
  autoApproval: TAutoApprovalOutcome | null;
};

export type BreakGlassBypassMetadata = {
  grantId: string;
  bypassReason: string;
  approverCount: number;
};

export type TDecorationContext = {
  getUserGroupIds: () => Promise<Set<string>>;
  grantsByRequestId?: Map<string, { isBreakGlass: boolean; bypassReason: string | null }>;
  policyById?: Map<string, TApprovalPolicies>;
  bypassersByPolicyId?: Map<string, PolicyBypasser[]>;
};

export interface ApprovalPolicyStep {
  name?: string | null;
  requiredApprovals: number;
  notifyApprovers?: boolean | null;
  approvers: {
    type: ApproverType;
    id: string;
  }[];
}

export interface PolicyBypasser {
  type: ApproverType;
  id: string;
}

// Policy DTOs
export interface TCreatePolicyDTO {
  scope: ApprovalPolicyScope;
  scopeId: string;
  name: TApprovalPolicy["name"];
  maxRequestTtl?: TApprovalPolicy["maxRequestTtl"];
  conditions: TApprovalPolicy["conditions"]["conditions"];
  constraints: TApprovalPolicy["constraints"]["constraints"];
  steps: ApprovalPolicyStep[];
  bypassForMachineIdentities?: boolean;
  enforcementLevel?: EnforcementLevel;
  bypassers?: PolicyBypasser[];
  autoApproval?: TAutoApprovalConfig;
}

export interface TUpdatePolicyDTO {
  name?: TApprovalPolicy["name"];
  maxRequestTtl?: TApprovalPolicy["maxRequestTtl"];
  conditions?: TApprovalPolicy["conditions"]["conditions"];
  constraints?: TApprovalPolicy["constraints"]["constraints"];
  steps?: ApprovalPolicyStep[];
  bypassForMachineIdentities?: boolean;
  enforcementLevel?: EnforcementLevel;
  bypassers?: PolicyBypasser[];
  autoApproval?: TAutoApprovalConfig;
}

// Request DTOs
export interface TCreateRequestDTO {
  scope: ApprovalPolicyScope;
  scopeId: string;
  // Secret access and secret change requests are created in their bridges, not through this DTO.
  requestData: Exclude<TApprovalRequestData, TSecretAccessRequestData | TSecretChangeRequestData>;
  justification?: TApprovalRequest["justification"];
  requestDuration?: string | null;
  // Set by a caller that decides the request in the same breath (break-glass), so approvers are not
  // asked to act on something that is already resolved
  skipApproverNotification?: boolean;
  autoApprovalInputs?: TAutoApprovalInputValue[];
  // Break-glass approves the request itself, so its rules are not evaluated
  skipAutoApproval?: boolean;
}

export interface TCreateRequestFromPolicyDTO {
  projectId: string;
  organizationId: string;
  policy: TApprovalPolicy;
  requestData: TApprovalRequest["requestData"]["requestData"];
  justification?: string | null;
  expiresAt?: Date | null;
  requesterUserId?: string | null;
  machineIdentityId?: string | null;
  requesterName: string;
  requesterEmail: string;
  skipApproverNotification?: boolean;
  deferApproverNotification?: boolean;
  autoApprovalEvidence?: TAutoApprovalEvidence | null;
  tx?: Knex;
}

export type TApprovalNotification = {
  inApp?: { type: NotificationType; title: string; body: string; link?: string };
  email?: { subjectLine: string; template: SmtpTemplates; substitutions: Record<string, unknown> };
  chat?: { workflowIntegrationId: string; channelIds: string[]; message: ChatMessage }[];
  slackDirectMessage?: TApprovalSlackDirectMessage;
};

// The one extension point: a policy type implements this and registers it at wiring time. Only the
// first three members are required; everything else falls back to shared behaviour.
export type TApprovalResource<
  I extends TApprovalPolicyInputs = TApprovalPolicyInputs,
  P extends TApprovalPolicy = TApprovalPolicy,
  R extends TApprovalRequestData = TApprovalRequestData
> = {
  matchPolicy: (projectId: string, inputs: I) => Promise<P | null>;
  canAccess: (projectId: string, actorId: string, inputs: I) => Promise<TApprovalRequestGrants | null>;
  validateConstraints: (policy: P, requestData: R) => { valid: boolean; errors?: string[] };

  // What a save stores for the conditions the caller sent, for a type whose conditions name things that can be renamed
  // or not exist: it refuses a name it can't find and stores what the name refers to. `stored` is the policy's
  // conditions before an update.
  resolveConditions?: (args: {
    projectId: string;
    scopeId: string | null;
    conditions: TApprovalPolicyConditions;
    stored?: TApprovalPolicyConditions;
    tx: Knex;
  }) => Promise<TApprovalPolicyConditions>;
  // The conditions a response returns for each stored policy, in order.
  presentConditions?: (policies: { conditions?: unknown }[], tx?: Knex) => Promise<TApprovalPolicyConditions[]>;
  // The inputs matchPolicy needs, from the ones a caller of the policy match endpoint sent. Null when they name nothing
  // a policy could cover.
  resolveMatchInputs?: (projectId: string, inputs: Omit<I, "profileId">) => Promise<I | null>;

  // The constraints an update stores, from the stored ones and the ones the caller sent. Without it, an update
  // replaces the stored constraints with the ones it sent.
  updateConstraints?: (
    stored: TApprovalPolicy["constraints"]["constraints"] | undefined,
    update: TApprovalPolicy["constraints"]["constraints"]
  ) => TApprovalPolicy["constraints"]["constraints"];

  // Whatever the approval entitles the requester to goes in the Tx variant, which commits with the
  // approval; anything reaching outside the database goes in postApprovalRoutine, after the commit. Each
  // runs at most once, for the approval that completes the request.
  postApprovalTxRoutine?: (
    request: TApprovalRequest,
    tx: Knex,
    breakGlass?: { bypassReason: string }
  ) => Promise<{ grantId: string } | void>;
  postApprovalRoutine?: (request: TApprovalRequest, actor?: TApprovalActor) => Promise<void>;

  // Policies of this type can hold auto-approval rules
  supportsAutoApproval?: boolean;
  // Their rules can check the requester's device, read through getAutoApprovalDevice
  supportsDevicePosture?: boolean;
  // A passed device check attached to the request, for the rules' device posture conditions
  getAutoApprovalDevice?: (args: {
    projectId: string;
    requestData: TApprovalRequestData;
    actor: TApprovalActorContext;
  }) => Promise<TAutoApprovalContext["device"]>;
  // Whether the policy's auto-approval rules may decide this request
  allowsAutoApproval?: (args: {
    projectId: string;
    requestData: TApprovalRequestData | TApprovalPolicyInputs;
    tx?: Knex;
  }) => Promise<boolean>;
  postRejectionRoutine?: (request: TApprovalRequest) => Promise<void>;

  // Whether a stored grant's attributes or a request's payload is for the thing these inputs name.
  // Without it the access-status and reaping helpers have nothing to match on.
  matchesInputs?: (payload: unknown, inputs: TApprovalPolicyInputs) => boolean;

  // The product analytics a lifecycle action owes, so the shared route does not have to know which
  // products it is serving. Returning nothing records nothing.
  buildTelemetryEvent?: (args: {
    action: ApprovalAuditAction;
    request: TApprovalRequests;
    distinctId: string;
    decision?: string;
  }) => Promise<TPostHogEvent | null>;

  // Whether the actor is still an approver for the scope, for a type where the request's creation-time
  // approver snapshot can outlive the membership behind it.
  isLiveApprover?: (args: {
    projectId: string;
    scopeId: string;
    actor: TApprovalActor;
    userGroupIds: Set<string>;
  }) => Promise<boolean>;

  // Which of these pending requests too few of their saved approvers can still approve for them ever to pass, for a
  // type where that snapshot can outlive the membership behind it. Takes them as a batch so a list costs the same reads
  // as one request per scope. Reads go through tx.
  findUndecidableRequestIds?: (args: {
    requests: {
      request: TApprovalRequests;
      steps: {
        stepNumber: number;
        requiredApprovals: number;
        approvers: { type: ApproverType; id: string }[];
        approvals: { approverUserId: string }[];
      }[];
    }[];
    tx: Knex;
  }) => Promise<Set<string>>;

  // The audit event a lifecycle action owes. A type whose auditors filter on resource ids contributes
  // its own event here; returning nothing leaves the generic approval event in place.
  buildAuditEvent?: (args: {
    action: ApprovalAuditAction;
    request: TApprovalRequests;
    grantId?: string;
    actorId: string;
    comment?: string;
    bypassReason?: string;
  }) => Promise<Event | null>;

  // Copy and chat routing for a lifecycle event. Returning nothing sends nothing.
  buildNotification?: (args: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequests;
    // The name of the user who approved or rejected the request; set on those two events only.
    decidedBy?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }) => Promise<TApprovalNotification | null>;
  // The domain event a lifecycle event owes; called inside the transaction, so it must not touch the database.
  buildEvent?: (args: {
    event: ApprovalNotificationEvent | ApprovalRequestClosure;
    request: TApprovalRequests;
  }) => TEventInput | null;
  // Checked on every click, so turning decisions off also disables buttons already posted.
  allowsSlackDecisions?: (request: TApprovalRequests, workflowIntegrationId: string) => Promise<boolean>;
  // Narrows the notified approvers to those still eligible, for a type where an approver row can
  // outlive the membership behind it.
  filterActiveApprovers?: (
    request: TApprovalRequests,
    approvers: { type: ApproverType; id: string }[]
  ) => Promise<{ type: ApproverType; id: string }[]>;

  // Scope and authorization the service cannot work out on its own. Without these it resolves project
  // and application scopes itself, authorizes policy CRUD against project admin, and requires
  // approvers to be project members.
  resolveScope?: (scopeId: string) => Promise<{ projectId: string }>;
  // The default reads as an invitation to go ahead, which is wrong where an unconfigured scope is a
  // misconfiguration to report.
  noMatchingPolicyMessage?: string;
  assertCanManagePolicy?: (args: {
    projectId: string;
    scopeId: string | null;
    actor: TApprovalActor;
    action: ApplicationApprovalPolicyPermissionActions;
  }) => Promise<void>;

  // Whether the actor may read a scope's requests and grants, for a type whose read authority is the
  // scope rather than the project.
  canReadScope?: (args: { projectId: string; scopeId: string | null; actor: TApprovalActor }) => Promise<boolean>;

  // Set where a scope may carry at most one policy, so creating a second is refused rather than ignored.
  singlePolicyPerScope?: boolean;

  // The only scope this type's policies may be created against, paired with resolveScope.
  scopeType?: ApprovalPolicyScope;
  verifyPolicyActors?: (args: {
    projectId: string;
    scopeId: string | null;
    approvers: PolicyBypasser[];
    bypassers: PolicyBypasser[];
  }) => Promise<void>;
  assertCanCreateRequest?: (args: {
    projectId: string;
    policy: TApprovalPolicy;
    requestData: TApprovalRequestData;
    actor: TApprovalActor;
    hasAutoApprovalRules: boolean;
    skipsAutoApproval: boolean;
  }) => Promise<void>;
  // Runs only when the request is about to be stored as pending: after auto-approval, never for approved requests.
  assertCanCreatePendingRequest?: (args: {
    projectId: string;
    requestData: TApprovalRequestData;
    actor: TApprovalActor;
    skipsApproverNotification: boolean;
  }) => Promise<void>;
  // stepApprovers are the saved approver entries of the step being decided. tx is set when the check runs under the
  // request's lock, which happens only for a type that sets assertCanReviewReadsThroughTx: its reads must all go
  // through tx, since a read on the pool there takes a second connection while the transaction holds one.
  assertCanReview?: (args: {
    request: TApprovalRequests;
    decision: ApprovalRequestApprovalDecision;
    actor: TApprovalActor;
    userGroupIds: Set<string>;
    stepApprovers: { type: ApproverType; id: string }[];
    tx?: Knex;
  }) => Promise<void>;
  assertCanReviewReadsThroughTx?: boolean;
  // The default treats an empty bypasser list as everybody; a type reading it the other way says so here.
  isBreakGlassEligible?: (args: {
    request: TApprovalRequests;
    policy: TApprovalPolicies;
    bypassers: PolicyBypasser[];
    actor: TApprovalActor;
    userGroupIds: Set<string>;
  }) => Promise<boolean>;
  assertCanRevokeGrant?: (args: {
    grant: TApprovalRequestGrants;
    request: TApprovalRequests | null;
    actor: TApprovalActor;
  }) => Promise<void>;
  // Returns the side effects to fire once the revocation is durable, so a caller inside a transaction
  // that can still roll back cuts nothing early.
  onGrantRevoked?: (args: { grant: TApprovalRequestGrants; actorId: string; tx?: Knex }) => Promise<() => void>;
};

export enum ApprovalAccessStatus {
  None = "none",
  Pending = "pending",
  Granted = "granted"
}

export type TApprovalAccessStatus = {
  accessStatus: ApprovalAccessStatus;
  grantExpiresAt: Date | null;
  pendingRequestId: string | null;
};

export type TApprovalScopeConfiguration = {
  steps: { requiredApprovals: number; approvers: PolicyBypasser[] }[];
  bypassers: PolicyBypasser[];
  autoApproval: TAutoApprovalPolicyResponse;
};

export type TApprovalResourceRegistry = Partial<Record<ApprovalPolicyType, TApprovalResource>>;

export type TApprovalRequestSubjectMetadata = {
  certificateRequestId?: string;
  certificateId?: string;
  certificateName?: string;
  commonName?: string;
  profileName?: string;
  signerId?: string;
  signerName?: string;
};
