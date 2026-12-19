import { TApprovalGrantRecord } from "../models/approval-grant";
import { TApprovalPolicyRecord } from "../models/approval-policy";
import { TApprovalRequestRecord } from "../models/approval-request";
import { TApprovalSlackMessageRecord } from "../models/approval-slack-message";
import { TAutoApprovalConfigRecord } from "../models/auto-approval-config";
import { TDelegatedApprovalPolicyRecord } from "../models/delegated-approval-policy";
import { TDelegatedApprovalRequestRecord } from "../models/delegated-approval-request";
import { TPolicySecretEnvironmentRecord } from "../models/policy-secret-environment";

type TRows = {
  policies: Map<string, TApprovalPolicyRecord>;
  requests: Map<string, TApprovalRequestRecord & { seq: number }>;
  grants: Map<string, TApprovalGrantRecord & { seq: number }>;
  autoApprovalConfigs: Map<string, TAutoApprovalConfigRecord>;
  delegatedPolicies: Map<string, TDelegatedApprovalPolicyRecord>;
  delegatedRequests: Map<string, TDelegatedApprovalRequestRecord>;
  slackMessages: Map<string, TApprovalSlackMessageRecord & { seq: number }>;
  secretEnvironments: TPolicySecretEnvironmentRecord[];
  seq: number;
};

const emptyRows = (): TRows => ({
  policies: new Map(),
  requests: new Map(),
  grants: new Map(),
  autoApprovalConfigs: new Map(),
  delegatedPolicies: new Map(),
  delegatedRequests: new Map(),
  slackMessages: new Map(),
  secretEnvironments: [],
  seq: 0
});

// The approval tables in memory. Rows are plain records, cloned on the way in and out, so a model a caller holds never
// shares state with the stored row.
export class InMemoryApprovalsState {
  rows: TRows = emptyRows();

  constructor(readonly now: () => Date = () => new Date()) {}

  nextSeq(): number {
    this.rows.seq += 1;
    return this.rows.seq;
  }

  // A row write moves updatedAt forward even when the clock hasn't, as the trigger's now() does across transactions.
  touch(previous: Date): Date {
    const now = this.now();
    return now.getTime() > previous.getTime() ? now : new Date(previous.getTime() + 1);
  }

  snapshot(): unknown {
    return structuredClone(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = structuredClone(snapshot as TRows);
  }
}

export const clone = <T>(value: T): T => structuredClone(value);
