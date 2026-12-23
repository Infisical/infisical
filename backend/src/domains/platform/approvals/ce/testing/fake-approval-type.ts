/* eslint-disable class-methods-use-this */
import { randomUUID } from "node:crypto";

import { ApprovalPolicyType } from "../models/enums";
import {
  TApprovalActor,
  TApprovalGrantView,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestView,
  TApprovalType
} from "../services/dependencies";

export type TApprovalTypeHookCall =
  | { hook: "prepareGrant"; requestId: string; bypassReason: string | null }
  | { hook: "onGrantIssuedWithin"; requestId: string; grantId: string }
  | { hook: "postApprovalRoutine"; requestId: string; actorId?: string }
  | { hook: "postRejectionRoutine"; requestId: string; status: string }
  | { hook: "afterGrantRevoked"; grant: TApprovalGrantView; actorId: string };

// Permissive gates, a grant per approval, and every hook call recorded in order. Override what the test is about.
export class FakeApprovalType implements TApprovalType {
  readonly type: ApprovalPolicyType;

  calls: TApprovalTypeHookCall[] = [];

  scopeType?: TApprovalType["scopeType"];

  resolveScope?: TApprovalType["resolveScope"];

  singlePolicyPerScope?: boolean;

  noMatchingPolicyMessage?: string;

  assertCanWithdraw?: TApprovalType["assertCanWithdraw"];

  allowsSelfRejection?: boolean;

  cancelRefusedMessage?: string;

  revokeRefusedMessage?: string;

  isBreakGlassEligible?: TApprovalType["isBreakGlassEligible"];

  assertCanReview?: TApprovalType["assertCanReview"];

  assertCanReviewWithin?: TApprovalType["assertCanReviewWithin"];

  allowsSlackDecisions?: TApprovalType["allowsSlackDecisions"];

  allowsAutoApproval?: TApprovalType["allowsAutoApproval"];

  getAutoApprovalDevice?: TApprovalType["getAutoApprovalDevice"];

  buildDelegatedDispatchDetails?: TApprovalType["buildDelegatedDispatchDetails"];

  buildAuditEvent?: TApprovalType["buildAuditEvent"];

  selfApprovalMessage?: string;

  canReadScope?: TApprovalType["canReadScope"];

  isLiveApprover?: TApprovalType["isLiveApprover"];

  findUndecidableRequestIds?: TApprovalType["findUndecidableRequestIds"];

  updateConstraints?: TApprovalType["updateConstraints"];

  announcesEachStep?: boolean;

  assertWithinPolicyLimit?: TApprovalType["assertWithinPolicyLimit"];

  constructor(type: ApprovalPolicyType = ApprovalPolicyType.PamAccess) {
    this.type = type;
  }

  hooks(name: TApprovalTypeHookCall["hook"]): TApprovalTypeHookCall[] {
    return this.calls.filter((call) => call.hook === name);
  }

  revokedGrants(): { actorId: string; grant: TApprovalGrantView }[] {
    return this.calls.flatMap((call) =>
      call.hook === "afterGrantRevoked" ? [{ actorId: call.actorId, grant: call.grant }] : []
    );
  }

  matchPolicy = async (reads: TApprovalReads, projectId: string): Promise<TApprovalPolicyView | null> =>
    (await reads.listPolicies({ type: this.type, projectId }))[0] ?? null;

  validateConstraints = () => ({ valid: true });

  matchesInputs = (payload: unknown, inputs: unknown) =>
    (payload as { resourceId?: string } | null)?.resourceId === (inputs as { resourceId?: string }).resourceId;

  assertCanManagePolicy = async () => {};

  verifyPolicyActors = async () => {};

  assertCanSubmit = async () => {};

  assertCanRevokeGrant = async () => {};

  prepareGrant?: TApprovalType["prepareGrant"] = async (request, breakGlass) => {
    this.calls.push({ hook: "prepareGrant", requestId: request.id, bypassReason: breakGlass?.bypassReason ?? null });
    return { attributes: request.requestData.requestData, expiresAt: null };
  };

  onGrantIssuedWithin?: TApprovalType["onGrantIssuedWithin"] = async (_tx, { request, grant }) => {
    this.calls.push({ hook: "onGrantIssuedWithin", requestId: request.id, grantId: grant.id });
  };

  postApprovalRoutine = async (request: TApprovalRequestView, actor?: TApprovalActor) => {
    this.calls.push({ hook: "postApprovalRoutine", requestId: request.id, actorId: actor?.id });
  };

  postRejectionRoutine = async (request: TApprovalRequestView) => {
    this.calls.push({ hook: "postRejectionRoutine", requestId: request.id, status: request.status });
  };

  afterGrantRevoked = async ({ grant, actorId }: { grant: TApprovalGrantView; actorId: string }) => {
    this.calls.push({ hook: "afterGrantRevoked", grant, actorId });
  };

  buildEvent = ({ event, request }: { event: string; request: TApprovalRequestView }) => ({
    id: randomUUID(),
    type: `approvals.request.${event}`,
    data: { requestId: request.id }
  });
}
