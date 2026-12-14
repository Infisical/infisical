import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import type { TDevicePostureFacts } from "@app/ee/services/pam-device-posture/pam-device-posture-fns";
import type { TPamDevicePosturePolicy } from "@app/ee/services/pam-device-posture/pam-device-posture-schemas";
import { TAiJudgeResult, TAiRequestContext } from "@app/services/ai/ai-types";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

import { IncidentIoRequesterConstraint } from "./providers/incident-io-auto-approval-constants";
import { JIRA_SUBMITTED_TICKET_SUBJECT, JiraTicketConstraint } from "./providers/jira-auto-approval-constants";
import { LINEAR_SUBMITTED_ISSUE_SUBJECT, LinearIssueConstraint } from "./providers/linear-auto-approval-constants";

// Conditions on the requester's own account in a service carry this subject and no input
export const AUTO_APPROVAL_REQUESTER_SUBJECT = "requester";

// The check on the requester's own Infisical user and groups, which carries the requester subject and no connection
export const AUTO_APPROVAL_REQUESTER_CONSTRAINT = "is-one-of";

export const AUTO_APPROVAL_AI_SUBJECT = "ai";
export const AUTO_APPROVAL_AI_SUBJECT_LABEL = "AI";
export const AUTO_APPROVAL_AI_CONSTRAINT = "approves";
export const AUTO_APPROVAL_AI_CONSTRAINT_LABEL = "approves the request";

export const AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT = "device-posture";
export const AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT_LABEL = "Device";
export const AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT = "passes";
export const AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT_LABEL = "passes the posture checks";

export enum AutoApprovalConstraintValue {
  None = "none",
  One = "one",
  Many = "many"
}

export type TAutoApprovalOption = { value: string; label: string };

export type TAutoApprovalProviderDeps = {
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">;
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "runWithPoolFailover">;
  signal?: AbortSignal;
};

// Infisical runs this check itself, against its own approved requests, on every record a requester links
export const AUTO_APPROVAL_UNUSED_CONSTRAINT = "not-used-before";
export const AUTO_APPROVAL_UNUSED_CONSTRAINT_LABEL = "hasn't been used before";

export type TAutoApprovalContext = {
  requester: {
    email: string | null;
  };
  request?: Omit<TAiRequestContext, "inputs">;
  changeRequestedAt?: Date | null;
  // The device check the requester attached, with the account's device posture policy to judge it by
  device?: {
    verificationId: string;
    serialNumber: string;
    facts: TDevicePostureFacts;
    policy: TPamDevicePosturePolicy;
  } | null;
};

export type TAutoApprovalTestResult = { pass: boolean; reason?: string };

export type TAutoApprovalConstraint<TConn, TFacts> = {
  label: string;
  value: AutoApprovalConstraintValue;
  policyTypes?: ApprovalPolicyType[];
  // Most distinct values a policy's rules can give this check in total, when each one costs a call to the service
  maxValues?: number;
  // Picker values, filtered by search and by the values picked in the rule's other conditions
  listOptions?: (
    conn: TConn,
    // selected holds this condition's own picked values, which the options include so they keep their labels
    args: { search?: string; siblings: Record<string, string[]>; selected: string[] },
    deps: TAutoApprovalProviderDeps
  ) => Promise<TAutoApprovalOption[]>;
  // Pure; the reason is shown to requesters and approvers
  test: (facts: TFacts, values: string[], ctx: TAutoApprovalContext) => TAutoApprovalTestResult;
  // How the condition's description shows its values, such as a schedule's name for its ID
  describeValues?: (facts: TFacts, values: string[]) => string[];
  // Other checks on the same record that a rule must also use, with the short name and the reason shown when missing
  requires?: TAutoApprovalRequiredCheck[];
};

export type TAutoApprovalRequiredCheck = { constraint: string; name: string; reason: string };

export type TAutoApprovalSubjectInput<TConn> = {
  label: string;
  placeholder: string;
  // Throws a BadRequestError naming the expected format, or the site the value should point at
  parse: (userInput: string, conn: TConn) => string;
  getUrl?: (id: string, conn: TConn) => string;
};

export type TAutoApprovalSubject<TConn, TFacts> = {
  label: string;
  input: TAutoApprovalSubjectInput<TConn> | null;
  // Fetches the subject once per request, limited to what the constraints in use need. id is null for
  // the requester, who is found through ctx. Throws a BadRequestError whose message is the reason shown.
  resolve: (
    conn: TConn,
    id: string | null,
    ctx: TAutoApprovalContext,
    // The constraints in use on this subject, each with every value the policy's conditions give it
    valuesByConstraint: Record<string, string[]>,
    deps: TAutoApprovalProviderDeps
  ) => Promise<TFacts>;
  constraints: Record<string, TAutoApprovalConstraint<TConn, TFacts>>;
  // An ID that survives renames and moves, so linking the same record under another name still counts as reuse
  getStableId?: (facts: TFacts) => string | null;
};

export type TAutoApprovalProvider<TConn = unknown> = {
  app: AppConnectionProvider;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  subjects: Record<string, TAutoApprovalSubject<TConn, any>>;
};

export type TAutoApprovalInputConfig = { connectionId: string; subject: string };

export type TAutoApprovalConditionConfig = {
  connectionId?: string | null;
  subject: string;
  constraint: string;
  values: string[];
  prompt?: string | null;
  contextConnectionIds?: string[];
};

export type TAutoApprovalRuleConfig = { name: string; conditions: TAutoApprovalConditionConfig[] };

export type TAutoApprovalConfig = {
  inputs: TAutoApprovalInputConfig[];
  rules: TAutoApprovalRuleConfig[];
};

export type TStoredAutoApproval = {
  inputs: (TAutoApprovalInputConfig & { id: string })[];
  rules: {
    id: string;
    name: string;
    conditions: (Omit<TAutoApprovalConditionConfig, "connectionId"> & {
      id: string;
      inputId: string | null;
      connectionId: string | null;
      prompt: string | null;
      contextConnectionIds: string[];
    })[];
  }[];
};

export type TAutoApprovalPolicyResponse = {
  inputs: (TAutoApprovalInputConfig & { id: string })[];
  rules: {
    id: string;
    name: string;
    conditions: (Omit<TAutoApprovalConditionConfig, "connectionId"> & {
      id: string;
      connectionId: string | null;
      prompt: string | null;
      contextConnectionIds: string[];
    })[];
  }[];
};

export type TAutoApprovalInputValue = { connectionId: string; subject: string; value: string };

export type TParsedAutoApprovalInput = {
  inputId: string;
  connectionId: string;
  subject: string;
  label: string;
  value: string;
  id: string;
  url: string | null;
};

// Snapshot taken at evaluation, so a request still reads correctly after the rules change
export type TAutoApprovalEvidence = {
  version: 1;
  evaluatedAt: string;
  approvedByRuleId: string | null;
  inputs: (TParsedAutoApprovalInput & { stableId: string })[];
  subjects: {
    connectionId: string | null;
    subject: string;
    inputId: string | null;
    // The service's data as fetched; kept for audit and never returned by the API
    facts: unknown;
    error: string | null;
  }[];
  rules: {
    id: string;
    name: string;
    passed: boolean;
    conditions: {
      id: string;
      connectionId: string | null;
      subject: string;
      constraint: string;
      values: string[];
      description: string;
      passed: boolean;
      reason: string | null;
      ai?: TAiJudgeResult | null;
    }[];
  }[];
};

export type TAutoApprovalAiOutcome = {
  model: string;
  approve: boolean;
  reason: string;
  error: string | null;
  toolCalls: {
    tool: string;
    connectionName: string | null;
    input: unknown;
    summary: string | null;
    error: string | null;
  }[];
};

export type TAutoApprovalOutcome = {
  approvedAt: Date | null;
  approvedByRuleId: string | null;
  inputs: { label: string; value: string; url: string | null }[];
  rules: {
    id: string;
    name: string;
    passed: boolean;
    conditions: {
      id: string;
      description: string;
      passed: boolean;
      reason: string | null;
      ai: TAutoApprovalAiOutcome | null;
    }[];
  }[];
};

// Which providers and conditions a product's policies may use. Listed by hand, never derived from the registry,
// so a new provider or condition is not offered to a product until someone decides it should be.
export type TAutoApprovalAvailability = {
  // Constraints per app connection and subject; an app left out is not offered
  providers: Partial<Record<AppConnectionProvider, Record<string, string[]>>>;
  requesterCheck: string[];
  ai: string[];
};

export const SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY: TAutoApprovalAvailability = {
  providers: {
    [AppConnectionProvider.Jira]: {
      [JIRA_SUBMITTED_TICKET_SUBJECT]: [
        JiraTicketConstraint.AssignedToRequester,
        JiraTicketConstraint.Approved,
        JiraTicketConstraint.Status,
        JiraTicketConstraint.Project,
        JiraTicketConstraint.Type,
        JiraTicketConstraint.Label,
        JiraTicketConstraint.CreatedAfterChange,
        JiraTicketConstraint.CreatedBeforeChange,
        AUTO_APPROVAL_UNUSED_CONSTRAINT
      ]
    },
    [AppConnectionProvider.IncidentIo]: {
      [AUTO_APPROVAL_REQUESTER_SUBJECT]: [IncidentIoRequesterConstraint.OnCall]
    },
    [AppConnectionProvider.Linear]: {
      [LINEAR_SUBMITTED_ISSUE_SUBJECT]: [
        LinearIssueConstraint.AssignedToRequester,
        LinearIssueConstraint.Status,
        LinearIssueConstraint.Team,
        LinearIssueConstraint.Label,
        LinearIssueConstraint.StatusSetBy,
        LinearIssueConstraint.CreatedAfterChange,
        LinearIssueConstraint.CreatedBeforeChange,
        AUTO_APPROVAL_UNUSED_CONSTRAINT
      ]
    }
  },
  requesterCheck: [AUTO_APPROVAL_REQUESTER_CONSTRAINT],
  ai: [AUTO_APPROVAL_AI_CONSTRAINT]
};
