import { TReadOptions } from "@app/domains/lib/data-access";
import { TTelemetryEntry } from "@app/domains/lib/telemetry";
import type { TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { ApprovalGrant, TApprovalGrantRecord } from "../../models/approval-grant";
import { TApprovalRequestRecord } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import { toAutoApprovalOutcome } from "../../models/auto-approval-rules";
import { TAutoApprovalOutcome } from "../../models/auto-approval-types";
import {
  ApprovalAccessStatus,
  ApprovalAuditAction,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType,
  PolicyManagementAction
} from "../../models/enums";
import { TAutoApprovalInputDetails, TAutoApprovalService } from "../auto-approval/service";
import { TApprovalActor, TApprovalApprover, TApprovalRequestView, TApprovalType } from "../dependencies";
import { ApprovalContext, PRIMARY, TApprovalsPoolStores } from "../helpers/approval-context";
import { keepReviewable } from "../helpers/approver-access";

export type TApprovalSubjectActor = { id: string; type: ActorType };

export type TAccessStatusResult = {
  accessStatus: ApprovalAccessStatus;
  grantExpiresAt: Date | null;
  pendingRequestId: string | null;
};

export type TRequestWithGrantState = TApprovalRequestRecord & {
  grantId: string | null;
  grantExpiresAt: Date | null;
  grantCreatedAt: Date | null;
  grantStatus: ApprovalRequestGrantStatus | null;
  isBreakGlass: boolean;
  bypassReason: string | null;
  autoApproval: TAutoApprovalOutcome | null;
};

export type TRosterApprover =
  | { type: ApproverType.User; name: string }
  | { type: ApproverType.Group; name: string; memberCount: number };

export type TApproverRoster = {
  steps: { requiredApprovals: number; approvers: TRosterApprover[] }[];
  autoApprovalInputs: TAutoApprovalInputDetails[];
  autoApprovalOnly: boolean;
};

export type TApprovalAccessService = {
  checkPolicyMatch(
    policyType: ApprovalPolicyType,
    input: { projectId: string; inputs: unknown },
    actor: TApprovalActor
  ): Promise<{
    requiresApproval: boolean;
    hasActiveGrant: boolean;
    constraints?: { accessDuration: { max: unknown } };
    autoApprovalInputs?: TAutoApprovalInputDetails[];
  }>;
  getActiveGrant(
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: unknown
  ): Promise<TApprovalGrantRecord | null>;
  // Reads the primary: a lagging replica could miss a device-bound grant and drop its device restriction.
  getActiveGrants(
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: unknown
  ): Promise<TApprovalGrantRecord[]>;
  getAccessStatuses(
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputsList: unknown[]
  ): Promise<TAccessStatusResult[]>;
  getApproverRoster(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    input: { projectId: string; scopeId: string; inputs: unknown },
    actor: TApprovalSubjectActor
  ): Promise<TApproverRoster>;
  listScopeRequests(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    page: { status?: ApprovalRequestStatus; offset?: number; limit?: number },
    actor: TApprovalActor
  ): Promise<{ requests: TRequestWithGrantState[]; totalCount: number }>;
  listPendingForApprover(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    input: { projectId: string; scopeId?: string },
    actor: TApprovalActor
  ): Promise<{ requests: TRequestWithGrantState[] }>;
  countPendingForApprover(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    projectId: string,
    actor: TApprovalActor
  ): Promise<{ pendingCount: number; isApprover: boolean }>;
  buildAuditEvent(args: {
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    grantId?: string;
    actorId: string;
    comment?: string;
    bypassReason?: string;
  }): Promise<TAuditLogEvent | null>;
  buildTelemetryEvent(args: {
    action: ApprovalAuditAction;
    request: TApprovalRequestView;
    decision?: string;
  }): Promise<TTelemetryEntry | null>;
};

const granteeOf = (actor: TApprovalSubjectActor) => ({
  id: actor.id,
  isMachineIdentity: actor.type === ActorType.IDENTITY
});

const matcherOf =
  ({ outcome }: TApprovalType) =>
  (payload: unknown, inputs: unknown) =>
    outcome.kind === "grant" && outcome.matches(payload, inputs);

export class ApprovalAccessService implements TApprovalAccessService {
  constructor(
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext,
    private readonly projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">,
    private readonly autoApprovalService: TAutoApprovalService
  ) {}

  private async matchingGrants(
    type: TApprovalType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: unknown,
    options?: TReadOptions
  ): Promise<ApprovalGrant[]> {
    const { outcome } = type;
    if (outcome.kind !== "grant") return [];
    const grants = await this.stores.approvalGrantStore.list(
      { type: type.type, projectId, status: ApprovalRequestGrantStatus.Active, grantee: granteeOf(actor) },
      options
    );
    return grants.filter((grant) => outcome.matches(grant.attributes, inputs));
  }

  private async hasUsableGrant(
    type: TApprovalType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: unknown
  ): Promise<boolean> {
    const now = this.context.now();
    const { outcome } = type;
    return (await this.matchingGrants(type, projectId, actor, inputs)).some(
      (grant) =>
        grant.isActive(now) && (outcome.kind !== "grant" || (outcome.hasStarted?.(grant.attributes, now) ?? true))
    );
  }

  private async autoApprovalRequestState(type: TApprovalType, projectId: string, policyId: string, data: unknown) {
    const stored = await this.stores.autoApprovalConfigStore.findByPolicyId(policyId);
    if (!stored?.hasRules) return { applies: false, inputs: [] as TAutoApprovalInputDetails[] };

    const allowed = (await type.features?.autoApproval?.allows?.({ projectId, requestData: data })) ?? true;
    if (!allowed) return { applies: false, inputs: [] as TAutoApprovalInputDetails[] };

    const record = stored.toJSON();
    return {
      applies: true,
      inputs: record.inputs.length ? await this.autoApprovalService.getInputDetails(record) : []
    };
  }

  private async attachGrantState(requests: TApprovalRequestRecord[]): Promise<TRequestWithGrantState[]> {
    const grants = requests.length
      ? await this.stores.approvalGrantStore.listByRequestIds(requests.map((request) => request.id))
      : [];
    const byRequestId = new Map(
      grants
        .map((grant) => grant.toJSON())
        .flatMap((grant) => (grant.requestId ? [[grant.requestId, grant] as const] : []))
    );
    return requests.map((request) => {
      const grant = byRequestId.get(request.id);
      return {
        ...request,
        grantId: grant?.id ?? null,
        grantExpiresAt: grant?.expiresAt ?? null,
        grantCreatedAt: grant?.createdAt ?? null,
        grantStatus: grant?.status ?? null,
        isBreakGlass: Boolean(grant?.isBreakGlass),
        bypassReason: grant?.bypassReason ?? null,
        autoApproval: toAutoApprovalOutcome(request)
      };
    });
  }

  async checkPolicyMatch(
    policyType: ApprovalPolicyType,
    { projectId, inputs }: { projectId: string; inputs: unknown },
    actor: TApprovalActor
  ) {
    await this.projectPermissionService.getProjectPermission({ actor, projectId });

    const type = this.context.type(policyType);
    const policy = await type.policy.match(this.context.reads, projectId, inputs);
    if (!policy) return { requiresApproval: false, hasActiveGrant: false };

    const activeGrant = await this.hasUsableGrant(type, projectId, actor, inputs);

    const innerConstraints = (policy.constraints as { constraints?: unknown } | null)?.constraints;
    const constraints =
      innerConstraints && typeof innerConstraints === "object" && "accessDuration" in innerConstraints
        ? { accessDuration: { max: (innerConstraints.accessDuration as { max: unknown }).max } }
        : undefined;

    return {
      requiresApproval: !activeGrant,
      hasActiveGrant: activeGrant,
      constraints,
      autoApprovalInputs: (await this.autoApprovalRequestState(type, projectId, policy.id, inputs)).inputs
    };
  }

  async getActiveGrant(
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: unknown
  ) {
    const matched = await this.matchingGrants(this.context.type(policyType), projectId, actor, inputs);
    const now = this.context.now();
    return (matched.find((grant) => grant.isActive(now)) ?? matched[0])?.toJSON() ?? null;
  }

  async getActiveGrants(
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: unknown
  ) {
    const matched = await this.matchingGrants(this.context.type(policyType), projectId, actor, inputs, PRIMARY);
    const now = this.context.now();
    return matched.filter((grant) => grant.isActive(now)).map((grant) => grant.toJSON());
  }

  async getAccessStatuses(
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputsList: unknown[]
  ): Promise<TAccessStatusResult[]> {
    const empty = { accessStatus: ApprovalAccessStatus.None, grantExpiresAt: null, pendingRequestId: null };
    if (inputsList.length === 0) return [];

    const type = this.context.type(policyType);
    const grantee = granteeOf(actor);
    const [grants, pendingRequests] = await Promise.all([
      this.stores.approvalGrantStore.list({
        type: policyType,
        projectId,
        status: ApprovalRequestGrantStatus.Active,
        grantee
      }),
      this.stores.approvalRequestStore.listPendingByRequester({ type: policyType, projectId, requester: grantee })
    ]);

    const matches = matcherOf(type);
    const now = this.context.now();
    const liveGrants = grants.filter((grant) => grant.isActive(now));
    const pending = pendingRequests.map((request) => request.toJSON());

    return inputsList.map((inputs) => {
      const grant = liveGrants.find((candidate) => matches(candidate.attributes, inputs));
      if (grant) {
        return {
          accessStatus: ApprovalAccessStatus.Granted,
          grantExpiresAt: grant.expiresAt,
          pendingRequestId: null
        };
      }

      const match = pending.find((request) => matches(request.requestData.requestData, inputs));
      return match
        ? { accessStatus: ApprovalAccessStatus.Pending, grantExpiresAt: null, pendingRequestId: match.id }
        : empty;
    });
  }

  async getApproverRoster(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    { projectId, scopeId, inputs }: { projectId: string; scopeId: string; inputs: unknown },
    actor: TApprovalSubjectActor
  ): Promise<TApproverRoster> {
    const type = this.context.type(policyType);
    const [policy] = await this.stores.approvalPolicyStore.listByScope({
      type: policyType,
      projectId,
      scopeType: scope,
      scopeId
    });

    const livePolicySteps = policy?.steps ?? [];
    let steps: { requiredApprovals: number; approvers: TApprovalApprover[] }[] = livePolicySteps.map((step) => ({
      requiredApprovals: step.requiredApprovals,
      approvers: step.approvers
    }));

    const pending = await this.stores.approvalRequestStore.listPendingByRequester({
      type: policyType,
      projectId,
      requester: granteeOf(actor)
    });
    const pendingForSubject = pending.find((request) =>
      matcherOf(type)(request.toJSON().requestData.requestData, inputs)
    );

    if (pendingForSubject) {
      const liveKeys = new Set(livePolicySteps.flatMap((step) => step.approvers.map((a) => `${a.type}:${a.id}`)));
      steps = pendingForSubject.toJSON().steps.map((step) => ({
        requiredApprovals: step.requiredApprovals,
        approvers: step.approvers.filter((a) => liveKeys.has(`${a.type}:${a.id}`))
      }));
    }

    const autoApproval = policy
      ? await this.autoApprovalRequestState(type, projectId, policy.id, inputs)
      : { applies: false, inputs: [] as TAutoApprovalInputDetails[] };
    // With no approvers, a request is only granted if a rule approves it when it's submitted.
    const autoApprovalOnly = autoApproval.applies && !steps.some((step) => step.approvers.length > 0);

    if (steps.length === 0) return { steps: [], autoApprovalInputs: autoApproval.inputs, autoApprovalOnly };

    const approvers = steps.flatMap((step) => step.approvers);
    const userIds = approvers.filter((a) => a.type === ApproverType.User).map((a) => a.id);
    const groupIds = approvers.filter((a) => a.type === ApproverType.Group).map((a) => a.id);
    const [userNames, groupNames, memberCounts] = await Promise.all([
      this.context.listUserNames(userIds),
      this.context.listGroupNames(groupIds),
      this.context.countGroupMembers(groupIds)
    ]);

    return {
      autoApprovalInputs: autoApproval.inputs,
      autoApprovalOnly,
      steps: steps.map((step) => ({
        requiredApprovals: step.requiredApprovals,
        approvers: step.approvers.map((a): TRosterApprover =>
          a.type === ApproverType.User
            ? { type: ApproverType.User, name: userNames.get(a.id) ?? "Unknown user" }
            : {
                type: ApproverType.Group,
                name: groupNames.get(a.id) ?? "Unknown group",
                memberCount: memberCounts.get(a.id) ?? 0
              }
        )
      }))
    };
  }

  async listScopeRequests(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    { status, offset, limit }: { status?: ApprovalRequestStatus; offset?: number; limit?: number },
    actor: TApprovalActor
  ) {
    const { projectId } = await this.context.resolveScope(scope, scopeId, policyType);
    await this.context.assertCanManagePolicy(
      { projectId, scopeType: scope, scopeId },
      actor,
      PolicyManagementAction.Read,
      policyType
    );

    const { requests, totalCount } = await this.stores.approvalRequestStore.listPage(
      { type: policyType, projectId, scopeType: scope, scopeId, ...(status ? { status } : {}) },
      { offset, limit }
    );
    return { requests: await this.attachGrantState(requests.map((request) => request.toJSON())), totalCount };
  }

  private async pendingForApprover(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    { projectId, scopeId }: { projectId: string; scopeId?: string },
    actor: TApprovalActor
  ): Promise<TApprovalRequestRecord[] | null> {
    const type = this.context.type(policyType);
    const userGroupIds = await this.context.userGroupIds(actor);
    const isApprover = await this.stores.approvalPolicyStore.isProjectApprover({
      projectId,
      userId: actor.id,
      groupIds: [...userGroupIds],
      type: policyType,
      scopeType: scope
    });
    if (!isApprover) return null;

    const now = this.context.now();
    const identity = ApproverIdentity.of(actor.id, userGroupIds);
    const requests = await this.stores.approvalRequestStore.list({
      type: policyType,
      projectId,
      status: ApprovalRequestStatus.Pending
    });
    const candidates = requests.filter((request) => {
      if (scopeId && request.scopeId !== scopeId) return false;
      if (request.isRequestedBy(actor)) return false;
      if (request.isExpired(now)) return false;
      return Boolean(request.currentStep()?.namesApprover(identity));
    });

    const reviewable = new Set(
      await keepReviewable({
        type,
        reviewer: { id: actor.id, userGroupIds },
        requests: candidates,
        approversOf: (request) => request.currentStep()?.approvers ?? [],
        policyStore: this.stores.approvalPolicyStore
      })
    );
    return candidates.filter((request) => reviewable.has(request)).map((request) => request.toJSON());
  }

  async listPendingForApprover(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    input: { projectId: string; scopeId?: string },
    actor: TApprovalActor
  ) {
    const pending = await this.pendingForApprover(policyType, scope, input, actor);
    return { requests: await this.attachGrantState(pending ?? []) };
  }

  async countPendingForApprover(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    projectId: string,
    actor: TApprovalActor
  ) {
    const pending = await this.pendingForApprover(policyType, scope, { projectId }, actor);
    return { pendingCount: pending?.length ?? 0, isApprover: pending !== null };
  }

  async buildAuditEvent(args: Parameters<TApprovalAccessService["buildAuditEvent"]>[0]) {
    return (
      (await this.context.type(args.request.type).messages?.audit?.({ ...args, reads: this.context.reads })) ?? null
    );
  }

  async buildTelemetryEvent(args: Parameters<TApprovalAccessService["buildTelemetryEvent"]>[0]) {
    return (await this.context.type(args.request.type).messages?.telemetry?.(args)) ?? null;
  }
}
