import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import type {
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import type { TEventEmitterService, TEventInput } from "@app/domains/platform/events/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthScopesOf } from "@app/lib/auth/principal";

import { ApprovalPolicy } from "../../models/approval-policy";
import { ApprovalRequest } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import { AutoApprovalConfig } from "../../models/auto-approval-config";
import { TAutoApprovalPolicyResponse } from "../../models/auto-approval-types";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApproverType,
  PolicyManagementAction
} from "../../models/enums";
import { TAutoApprovalService } from "../auto-approval/service";
import {
  TApprovalActor,
  TApprovalApprover,
  TApprovalGrantStore,
  TApprovalPolicyStore,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestStore,
  TApprovalRequestView,
  TApprovalsLegacyPorts,
  TApprovalSlackMessageStore,
  TApprovalsStores,
  TApprovalType,
  TAutoApprovalConfigStore,
  TDelegatedApprovalPolicyStore,
  TDelegatedApprovalRequestStore,
  TPolicySecretEnvironmentStore
} from "../dependencies";
import { TApprovalTypeRegistry } from "../type-registry/registry";

export type TApprovalsPoolStores = {
  approvalPolicyStore: TApprovalPolicyStore;
  approvalRequestStore: TApprovalRequestStore;
  approvalGrantStore: TApprovalGrantStore;
  autoApprovalConfigStore: TAutoApprovalConfigStore;
  delegatedApprovalPolicyStore: TDelegatedApprovalPolicyStore;
  delegatedApprovalRequestStore: TDelegatedApprovalRequestStore;
  approvalSlackMessageStore: TApprovalSlackMessageStore;
  policySecretEnvironmentStore: TPolicySecretEnvironmentStore;
};

export type TApprovalsServiceDeps = {
  transactionRunner: TTransactionRunner<TApprovalsStores>;
  // Outside a transaction: the replica, unless a read passes ReadFrom.Primary.
  stores: TApprovalsPoolStores;
  registry: TApprovalTypeRegistry;
  legacyPorts: { get(): TApprovalsLegacyPorts };
  eventEmitterService: TEventEmitterService;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  groupService: Pick<TGroupService, "findUserGroupsInOrg" | "findGroupsByIds">;
  groupMemberService: Pick<TGroupMemberService, "listUserIdsByGroupIds">;
  membershipService: Pick<TMembershipService, "listMembers" | "within">;
  userService: Pick<TUserService, "listUsersByIds">;
  autoApprovalService: TAutoApprovalService;
  now: () => Date;
};

export const PRIMARY: TReadOptions = { readFrom: ReadFrom.Primary };

export type TResolvedScope = { projectId: string; scopeType: string | null; scopeId: string | null };

// What every Approvals service shares: the registry, the reads a type's hooks get, and the checks more than one use
// case runs. Takes no transaction runner, so nothing here opens a transaction.
export class ApprovalContext {
  readonly reads: TApprovalReads;

  constructor(private readonly deps: Omit<TApprovalsServiceDeps, "transactionRunner">) {
    const { stores } = deps;
    this.reads = {
      listPolicies: async (filter, options) =>
        (await stores.approvalPolicyStore.listByScope(filter, options)).map((policy) => policy.toJSON()),
      findPolicy: async (policyId, options) =>
        (await stores.approvalPolicyStore.findById(policyId, options))?.toJSON() ?? null,
      listPoliciesByIds: async (policyIds, options) =>
        (await stores.approvalPolicyStore.listByIds(policyIds, options)).map((policy) => policy.toJSON()),
      findRequest: async (requestId, options) =>
        (await stores.approvalRequestStore.findById(requestId, options))?.toJSON() ?? null,
      listRequestsByIds: async (requestIds, options) =>
        (await stores.approvalRequestStore.listByIds(requestIds, options)).map((request) => request.toJSON()),
      listSecretEnvironments: async (filter, options) =>
        (await stores.policySecretEnvironmentStore.listInEnvironment(filter, options)).map((environment) =>
          environment.toJSON()
        ),
      listPendingRequests: async (filter, options) =>
        (await stores.approvalRequestStore.listPendingByRequester(filter, options)).map((request) => request.toJSON()),
      listActiveGrants: async ({ type, projectId, grantee }, options) =>
        (
          await stores.approvalGrantStore.list(
            { type, projectId, grantee, status: ApprovalRequestGrantStatus.Active },
            options
          )
        ).map((grant) => grant.toJSON())
    };
  }

  get registry(): TApprovalTypeRegistry {
    return this.deps.registry;
  }

  get ports(): TApprovalsLegacyPorts {
    return this.deps.legacyPorts.get();
  }

  now(): Date {
    return this.deps.now();
  }

  type(type: string): TApprovalType {
    return this.deps.registry.get(type);
  }

  findType(type: string): TApprovalType | undefined {
    return this.deps.registry.find(type);
  }

  // A request attributes its requester to exactly one column. Actor ids are unique across orgs but an actor can hold
  // tokens for several, and a requester match skips the permission check, so the token's org has to match too.
  static isRequester(
    request: { organizationId: string; requesterId?: string | null; machineIdentityId?: string | null },
    actor: { id: string; type: ActorType; orgId: string }
  ): boolean {
    if (request.organizationId !== actor.orgId) return false;
    return actor.type === ActorType.IDENTITY
      ? request.machineIdentityId === actor.id
      : request.requesterId === actor.id;
  }

  static namesApprover(approvers: TApprovalApprover[], actorId: string, userGroupIds: Set<string>): boolean {
    return approvers.some(
      (approver) =>
        (approver.type === ApproverType.User && approver.id === actorId) ||
        (approver.type === ApproverType.Group && userGroupIds.has(approver.id))
    );
  }

  static assertNotScopeNarrowed(actor: TApprovalActor): void {
    if (delegatedOauthScopesOf(actor.principal) !== undefined) {
      throw new PermissionDeniedError({
        message:
          "An OAuth application with scoped access cannot approve, reject, or bypass approval requests. Sign in to Infisical to review this request."
      });
    }
  }

  async userGroupIds(actor: { id: string; orgId: string }, options?: TReadOptions): Promise<Set<string>> {
    const groups = await this.deps.groupService.findUserGroupsInOrg({ orgId: actor.orgId, userId: actor.id }, options);
    return new Set(groups.map((group) => group.id));
  }

  // Read through the caller's transaction, so a check under its lock sees a group change committed before the lock.
  async userGroupIdsWithin(tx: TTransaction, actor: { id: string; orgId: string }): Promise<Set<string>> {
    const groups = await this.deps.membershipService
      .within(tx)
      .findUserGroupsInOrg({ orgId: actor.orgId, userId: actor.id });
    return new Set(groups.map((group) => group.id));
  }

  async assertOrgMember(organizationId: string, actor: TApprovalActor): Promise<void> {
    await this.deps.orgPermissionService.getOrgPermission({ actor, orgId: organizationId });
  }

  async resolveScope(scope: string, scopeId: string, policyType: string): Promise<TResolvedScope> {
    if (scope === ApprovalPolicyScope.Project) return { projectId: scopeId, scopeType: null, scopeId: null };

    const registeredScope = this.deps.registry.findScope(scope);
    if (registeredScope) {
      return { projectId: await registeredScope.resolveProjectId(scopeId), scopeType: scope, scopeId };
    }

    const type = this.findType(policyType);
    if (type?.resolveScope) {
      if (type.scopeType && scope !== type.scopeType) {
        throw new RuleViolationError({ message: `${policyType} policies must use the ${type.scopeType} scope` });
      }
      const { projectId } = await type.resolveScope(scopeId);
      return { projectId, scopeType: type.scopeType ?? scope, scopeId };
    }

    throw new RuleViolationError({ message: `Unsupported scope: ${String(scope)}` });
  }

  async assertCanManagePolicy(
    target: { projectId: string; scopeType: string | null; scopeId: string | null },
    actor: TApprovalActor,
    action: PolicyManagementAction,
    policyType: string
  ): Promise<void> {
    const type = this.findType(policyType);
    if (type?.assertCanManagePolicy) {
      await type.assertCanManagePolicy({ projectId: target.projectId, scopeId: target.scopeId, actor, action });
      return;
    }

    const registeredScope = target.scopeId ? this.deps.registry.findScope(target.scopeType) : undefined;
    if (registeredScope && target.scopeId) {
      await registeredScope.assertCanManagePolicies({
        projectId: target.projectId,
        scopeId: target.scopeId,
        actor,
        action
      });
      return;
    }

    const permission = await this.deps.projectPermissionService.getProjectPermission({
      actor,
      projectId: target.projectId
    });
    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new PermissionDeniedError({ message: "User has insufficient privileges" });
    }
  }

  async verifyProjectUserMembership(userIds: string[], orgId: string, projectId: string): Promise<void> {
    const uniqueUserIds = [...new Set(userIds)];
    if (uniqueUserIds.length === 0) return;

    const members = await this.deps.membershipService.listMembers(
      { scope: AccessScope.Project, orgId, projectId },
      { actorType: ActorType.USER }
    );
    const memberUserIds = new Set(members.map((member) => member.actor.id));
    const notInProject = uniqueUserIds.filter((id) => !memberUserIds.has(id));
    if (notInProject.length > 0) {
      throw new RuleViolationError({
        message: `Some users are not members of the project: ${notInProject.join(", ")}`
      });
    }
  }

  async verifyPolicyActors(args: {
    policyType: string;
    projectId: string;
    orgId: string;
    scopeType: string | null;
    scopeId: string | null;
    approvers: TApprovalApprover[];
    bypassers: TApprovalApprover[];
  }): Promise<void> {
    const type = this.findType(args.policyType);
    if (type?.verifyPolicyActors) {
      await type.verifyPolicyActors({
        projectId: args.projectId,
        scopeId: args.scopeId,
        approvers: args.approvers,
        bypassers: args.bypassers
      });
      return;
    }

    const registeredScope = args.scopeId ? this.deps.registry.findScope(args.scopeType) : undefined;
    if (registeredScope && args.scopeId) {
      await registeredScope.verifyApprovers({
        projectId: args.projectId,
        scopeId: args.scopeId,
        approvers: args.approvers
      });
    } else {
      await this.verifyProjectUserMembership(
        args.approvers.filter((approver) => approver.type === ApproverType.User).map((approver) => approver.id),
        args.orgId,
        args.projectId
      );
    }

    await this.verifyProjectUserMembership(
      args.bypassers.filter((bypasser) => bypasser.type === ApproverType.User).map((bypasser) => bypasser.id),
      args.orgId,
      args.projectId
    );
  }

  // The default treats an empty bypasser list as everybody; a type reading it another way supplies its own rule.
  async isBreakGlassEligible(args: {
    request: TApprovalRequestView;
    policy: ApprovalPolicy;
    actor: TApprovalActor;
    getUserGroupIds: () => Promise<Set<string>>;
  }): Promise<boolean> {
    const type = this.findType(args.policy.type);
    if (type?.isBreakGlassEligible) {
      return type.isBreakGlassEligible({
        request: args.request,
        policy: args.policy.toJSON(),
        bypassers: args.policy.bypassers,
        actor: args.actor,
        userGroupIds: await args.getUserGroupIds()
      });
    }
    const groupIds = args.policy.bypassers.some((bypasser) => bypasser.type === ApproverType.Group)
      ? await args.getUserGroupIds()
      : new Set<string>();
    return args.policy.allowsBypassBy(ApproverIdentity.of(args.actor.id, [...groupIds]));
  }

  // Validates the request's constraints against the policy as stored now.
  static assertConstraints(type: TApprovalType, policy: TApprovalPolicyView, requestData: unknown): void {
    const check = type.validateConstraints(policy, requestData);
    if (!check.valid) {
      throw new RuleViolationError({
        message: check.errors ? `Policy constraints not met: ${check.errors.join("; ")}` : "Policy constraints not met"
      });
    }
  }

  buildEvents(event: ApprovalNotificationEvent | ApprovalRequestClosure, requests: ApprovalRequest[]): TEventInput[] {
    return requests.flatMap(
      (request) => this.findType(request.type)?.buildEvent?.({ event, request: request.toJSON() }) ?? []
    );
  }

  // Emits in the caller's transaction, so the outbox row commits or rolls back with the change it reports.
  async emitWithin(
    tx: TTransaction,
    event: ApprovalNotificationEvent | ApprovalRequestClosure,
    requests: ApprovalRequest[]
  ): Promise<void> {
    const events = this.buildEvents(event, requests);
    if (events.length > 0) await this.deps.eventEmitterService.within(tx).emit(events);
  }

  notify(args: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequestView;
    approvers?: TApprovalApprover[];
    actorId?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }): Promise<void> {
    return this.ports.notifier.notify({ ...args, approvers: args.approvers ?? [], type: this.type(args.request.type) });
  }

  get autoApproval(): TAutoApprovalService {
    return this.deps.autoApprovalService;
  }

  toAutoApprovalResponse(config?: AutoApprovalConfig): TAutoApprovalPolicyResponse {
    return this.deps.autoApprovalService.toPolicyResponse(config?.toJSON());
  }

  async listUserNames(userIds: string[]): Promise<Map<string, string>> {
    const users = userIds.length ? await this.deps.userService.listUsersByIds(userIds) : [];
    return new Map(
      users.map((user) => [
        user.id,
        [user.firstName, user.lastName].filter(Boolean).join(" ") || user.username || "Unknown user"
      ])
    );
  }

  async listGroupNames(groupIds: string[]): Promise<Map<string, string>> {
    const groups = groupIds.length ? await this.deps.groupService.findGroupsByIds({ ids: groupIds }) : [];
    return new Map(groups.map((group) => [group.id, group.name]));
  }

  // Pending group members included, as approver lists have always counted them.
  async listGroupMemberIds(groupIds: string[]): Promise<Map<string, string[]>> {
    if (!groupIds.length) return new Map();
    return this.deps.groupMemberService.listUserIdsByGroupIds(groupIds);
  }

  async countGroupMembers(groupIds: string[]): Promise<Map<string, number>> {
    if (!groupIds.length) return new Map();
    const members = await this.deps.groupMemberService.listUserIdsByGroupIds(groupIds);
    return new Map(groupIds.map((groupId) => [groupId, members.get(groupId)?.length ?? 0]));
  }

  get projectPermissionService(): Pick<TProjectPermissionService, "getProjectPermission"> {
    return this.deps.projectPermissionService;
  }
}
