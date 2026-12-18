import { ActorType } from "@app/lib/auth/actor-types";

import { ApprovalGrant } from "../../models/approval-grant";
import { ApprovalPolicy } from "../../models/approval-policy";
import { TApprovalRequestRecord } from "../../models/approval-request";
import { toAutoApprovalOutcome } from "../../models/auto-approval-rules";
import { TAutoApprovalOutcome } from "../../models/auto-approval-types";
import { ApprovalRequestStatus } from "../../models/enums";
import { TApprovalActor } from "../dependencies";
import { ApprovalContext, TApprovalsPoolStores } from "./approval-context";

export type TBypassAffordances = { canBreakGlass: boolean; isBreakGlass: boolean; bypassReason: string | null };
export type TAutoApprovalAffordance = { autoApproval: TAutoApprovalOutcome | null };
export type TDecoratedRequest = TApprovalRequestRecord & TBypassAffordances & TAutoApprovalAffordance;

// Prefetched lookups for decorating a page of requests, so a list doesn't read per row.
export type TDecorationContext = {
  getUserGroupIds: () => Promise<Set<string>>;
  policyById?: Map<string, ApprovalPolicy>;
  grantsByRequestId?: Map<string, { isBreakGlass: boolean; bypassReason: string | null }>;
};

export class RequestDecorator {
  constructor(
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext
  ) {}

  buildContext(actor: TApprovalActor): TDecorationContext {
    let cached: Promise<Set<string>> | null = null;
    return {
      getUserGroupIds: () => {
        cached ??= this.context.userGroupIds(actor);
        return cached;
      }
    };
  }

  // Prefetches policies and the requester's grants for a page of requests of one break-glass type.
  async buildPageContext(actor: TApprovalActor, requests: TApprovalRequestRecord[]): Promise<TDecorationContext> {
    const ctx = this.buildContext(actor);
    const eligible = requests.filter(
      (request) => this.context.findType(request.type)?.isBreakGlassEligible !== undefined
    );
    if (eligible.length === 0) return ctx;

    const policyIds = [
      ...new Set(eligible.map((request) => request.policyId).filter((id): id is string => Boolean(id)))
    ];
    const [policies, grants] = await Promise.all([
      policyIds.length ? this.stores.approvalPolicyStore.listByIds(policyIds) : Promise.resolve([]),
      this.stores.approvalGrantStore.listByRequestIds(eligible.map((request) => request.id))
    ]);

    const requesterById = new Map(eligible.map((request) => [request.id, request.requesterId]));
    const grantsByRequestId = new Map<string, { isBreakGlass: boolean; bypassReason: string | null }>();
    for (const request of eligible) grantsByRequestId.set(request.id, { isBreakGlass: false, bypassReason: null });
    for (const grant of grants) {
      const record = grant.toJSON();
      if (record.requestId && record.granteeUserId && requesterById.get(record.requestId) === record.granteeUserId) {
        grantsByRequestId.set(record.requestId, {
          isBreakGlass: record.isBreakGlass,
          bypassReason: record.bypassReason
        });
      }
    }

    return { ...ctx, policyById: new Map(policies.map((policy) => [policy.id, policy])), grantsByRequestId };
  }

  async decorate(
    request: TApprovalRequestRecord,
    actor: TApprovalActor,
    ctx: TDecorationContext = this.buildContext(actor)
  ): Promise<TDecoratedRequest> {
    const autoApproval = toAutoApprovalOutcome(request, {
      hideAi: request.requesterId === actor.id
    });

    if (!this.context.findType(request.type)?.isBreakGlassEligible) {
      return { ...request, canBreakGlass: false, isBreakGlass: false, bypassReason: null, autoApproval };
    }

    let canBreakGlass = false;
    if (
      actor.type === ActorType.USER &&
      request.status === ApprovalRequestStatus.Pending &&
      request.requesterId === actor.id &&
      request.policyId
    ) {
      const policy =
        ctx.policyById?.get(request.policyId) ?? (await this.stores.approvalPolicyStore.findById(request.policyId));
      if (policy) {
        canBreakGlass = await this.context.isBreakGlassEligible({
          request,
          policy,
          actor,
          getUserGroupIds: ctx.getUserGroupIds
        });
      }
    }

    let isBreakGlass = false;
    let bypassReason: string | null = null;
    const prefetched = ctx.grantsByRequestId?.get(request.id);
    if (prefetched !== undefined) {
      ({ isBreakGlass, bypassReason } = prefetched);
    } else if (request.requesterId) {
      const grant = await this.findRequesterGrant(request.id, request.requesterId);
      if (grant) {
        const record = grant.toJSON();
        isBreakGlass = record.isBreakGlass;
        bypassReason = record.bypassReason;
      }
    }

    return { ...request, canBreakGlass, isBreakGlass, bypassReason, autoApproval };
  }

  decorateAll(requests: TApprovalRequestRecord[], actor: TApprovalActor, ctx: TDecorationContext) {
    return Promise.all(requests.map((request) => this.decorate(request, actor, ctx)));
  }

  private async findRequesterGrant(requestId: string, requesterId: string): Promise<ApprovalGrant | null> {
    const grants = await this.stores.approvalGrantStore.listByRequestIds([requestId]);
    return grants.find((grant) => grant.isHeldBy({ id: requesterId, isMachineIdentity: false })) ?? null;
  }
}
