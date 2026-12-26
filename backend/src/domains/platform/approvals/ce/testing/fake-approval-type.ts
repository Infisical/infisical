import { randomUUID } from "node:crypto";

import { ApprovalPolicyScope, ApprovalPolicyType } from "../models/enums";
import {
  optOut,
  TActionOutcome,
  TApprovalFeatures,
  TApprovalGrantView,
  TApprovalMessages,
  TApprovalPolicyRules,
  TApprovalRequestRules,
  TApprovalScope,
  TApprovalType,
  TApproverRules,
  TDecisionRules,
  TGrantOutcome
} from "../services/dependencies";

export type TApprovalTypeHookCall =
  | { hook: "prepare"; requestId: string; bypassReason: string | null }
  | { hook: "applyInTransaction"; requestId: string; grantId: string }
  | { hook: "runAfterCommit"; requestId: string; actorId?: string }
  | { hook: "onRejected"; requestId: string; status: string }
  | { hook: "revokeInTransaction"; grant: TApprovalGrantView; actorId: string }
  | { hook: "revokeSignals"; grantId: string };

// Open to anyone, on any folder of the given project.
export const fakeApprovalScope = (
  scopeType: ApprovalPolicyScope,
  projectId: string,
  overrides: Partial<TApprovalScope> = {}
): TApprovalScope => ({
  scopeType,
  resolveProjectId: async () => projectId,
  assertCanManagePolicies: async () => {},
  canReadRequests: async () => true,
  canReadGrants: async () => true,
  ...overrides
});

// Every approver keeps access, a grant per approval, and every hook call recorded in order. Override what the test is
// about, and set kind to "action" for a type that runs something instead of granting access.
export class FakeApprovalType implements TApprovalType {
  readonly type: ApprovalPolicyType;

  kind: TApprovalType["outcome"]["kind"] = "grant";

  calls: TApprovalTypeHookCall[] = [];

  scopes: TApprovalType["scopes"] = [ApprovalPolicyScope.Project];

  policy: TApprovalPolicyRules = {
    match: async (reads, projectId) => (await reads.listPolicies({ type: this.type, projectId }))[0] ?? null,
    validate: () => ({ valid: true })
  };

  approvers: TApproverRules = {
    filterActiveApprovers: async ({ approvers }) => approvers,
    refusals: { noAccess: "You no longer have access" },
    selfApproval: "allow"
  };

  decision: TDecisionRules = { assertRequestValid: optOut("Nothing changes under a test request") };

  requests: TApprovalRequestRules = { assertCanSubmit: async () => {} };

  messages: TApprovalMessages = {
    event: ({ event, request }) => ({
      id: randomUUID(),
      type: `approvals.request.${event}`,
      data: { requestId: request.id }
    })
  };

  features: TApprovalFeatures = {};

  grant: TGrantOutcome = {
    kind: "grant",
    prepare: async (request, breakGlass) => {
      this.calls.push({ hook: "prepare", requestId: request.id, bypassReason: breakGlass?.bypassReason ?? null });
      return { attributes: request.requestData.requestData, expiresAt: null };
    },
    matches: (payload, inputs) =>
      (payload as { resourceId?: string } | null)?.resourceId === (inputs as { resourceId?: string }).resourceId,
    applyInTransaction: async (_tx, { request, grant }) => {
      this.calls.push({ hook: "applyInTransaction", requestId: request.id, grantId: grant.id });
    },
    revokeInTransaction: async (_tx, { grant, actorId }) => {
      this.calls.push({ hook: "revokeInTransaction", grant, actorId });
      return () => {
        this.calls.push({ hook: "revokeSignals", grantId: grant.id });
      };
    },
    assertCanRevoke: async () => {}
  };

  action: TActionOutcome = {
    kind: "action",
    runAfterCommit: async (request, actor) => {
      this.calls.push({ hook: "runAfterCommit", requestId: request.id, actorId: actor?.id });
    },
    onRejected: async (request) => {
      this.calls.push({ hook: "onRejected", requestId: request.id, status: request.status });
    }
  };

  constructor(type: ApprovalPolicyType = ApprovalPolicyType.PamAccess) {
    this.type = type;
  }

  get outcome(): TGrantOutcome | TActionOutcome {
    return this.kind === "grant" ? this.grant : this.action;
  }

  hooks(name: TApprovalTypeHookCall["hook"]): TApprovalTypeHookCall[] {
    return this.calls.filter((call) => call.hook === name);
  }

  revokedGrants(): { actorId: string; grant: TApprovalGrantView }[] {
    return this.calls.flatMap((call) =>
      call.hook === "revokeInTransaction" ? [{ actorId: call.actorId, grant: call.grant }] : []
    );
  }
}
