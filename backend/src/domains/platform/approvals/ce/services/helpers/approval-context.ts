import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import type {
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthScopesOf } from "@app/lib/auth/principal";
import { logger } from "@app/lib/logger";

import { ApprovalPolicy } from "../../models/approval-policy";
import { ApprovalRequest } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApproverType,
  PolicyManagementAction
} from "../../models/enums";
import {
  TApprovalActor,
  TApprovalApprover,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestView,
  TApprovalScope,
  TApprovalScopeTarget,
  TApprovalsStores,
  TApprovalType,
  TReportApprovedActionFailure
} from "../dependencies";
import type { TApprovalNotificationService } from "../notifications/service";
import { TApprovalTypeRegistry } from "../type-registry/registry";

// Outside a transaction: the replica, unless a read passes ReadFrom.Primary. Locks need a transaction.
export type TApprovalsPoolStores = Omit<TApprovalsStores, "locks">;

export type TApprovalContextDeps = {
  stores: TApprovalsPoolStores;
  registry: TApprovalTypeRegistry;
  eventEmitterService: TEventEmitterService;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  groupService: Pick<TGroupService, "findUserGroupsInOrg" | "findGroupsByIds">;
  groupMemberService: Pick<TGroupMemberService, "listUserIdsByGroupIds">;
  membershipService: Pick<TMembershipService, "listMembers" | "within">;
  userService: Pick<TUserService, "listUsersByIds">;
  notificationService: TApprovalNotificationService;
  now: () => Date;
};

export const PRIMARY: TReadOptions = { readFrom: ReadFrom.Primary };

export type TResolvedScope = { projectId: string; scopeType: string | null; scopeId: string | null };

// Takes no transaction runner on purpose, so nothing here opens a transaction.
export class ApprovalContext {
  readonly reads: TApprovalReads;

  constructor(private readonly deps: TApprovalContextDeps) {
    const { stores } = deps;
    this.reads = {
      listPolicies: async (filter, options) =>
        (await stores.approvalPolicyStore.listByScope(filter, options)).map((policy) => policy.toJSON()),
      findPolicy: async (policyId, options) =>
        (await stores.approvalPolicyStore.findById(policyId, options))?.toJSON() ?? null,
      listPoliciesByIds: async (policyIds, options) =>
        (await stores.approvalPolicyStore.listByIds(policyIds, options)).map((policy) => policy.toJSON()),
      countPolicies: (filter, options) => stores.approvalPolicyStore.countInProjects(filter, options),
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
        ).map((grant) => grant.toJSON()),
      listGrantsByRequestIds: async (requestIds, options) =>
        (await stores.approvalGrantStore.listByRequestIds(requestIds, options)).map((grant) => grant.toJSON())
    };
  }

  get registry(): TApprovalTypeRegistry {
    return this.deps.registry;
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

  // The type's rules for the target's scope, or undefined at the project.
  scopeOf(policyType: string, scopeType: string | null | undefined): TApprovalScope | undefined {
    return this.findType(policyType)?.scopes.find(
      (scope): scope is TApprovalScope => scope !== ApprovalPolicyScope.Project && scope.scopeType === scopeType
    );
  }

  // Secret change has no registered type and works project-wide.
  isUsedProjectWide(policyType: string): boolean {
    return this.findType(policyType)?.scopes.includes(ApprovalPolicyScope.Project) ?? true;
  }

  private refuseScope(policyType: string, scope: string): never {
    const [only, ...others] = this.findType(policyType)?.scopes ?? [];
    if (only && only !== ApprovalPolicyScope.Project && others.length === 0) {
      throw new RuleViolationError({ message: `${policyType} policies must use the ${only.scopeType} scope` });
    }
    throw new RuleViolationError({ message: `Unsupported scope: ${scope}` });
  }

  async resolveScope(scopeType: string, scopeId: string, policyType: string): Promise<TResolvedScope> {
    if (scopeType === ApprovalPolicyScope.Project) return { projectId: scopeId, scopeType: null, scopeId: null };

    const scope = this.scopeOf(policyType, scopeType);
    if (!scope) return this.refuseScope(policyType, scopeType);
    return { projectId: await scope.resolveProjectId(scopeId), scopeType, scopeId };
  }

  async assertCanManagePolicy(
    target: TResolvedScope,
    actor: TApprovalActor,
    action: PolicyManagementAction,
    policyType: string
  ): Promise<void> {
    const scope = this.scopeOf(policyType, target.scopeType);
    if (scope && target.scopeId) {
      await scope.assertCanManagePolicies({ projectId: target.projectId, scopeId: target.scopeId, actor, action });
      return;
    }
    if (!this.isUsedProjectWide(policyType)) this.refuseScope(policyType, ApprovalPolicyScope.Project);

    const permission = await this.deps.projectPermissionService.getProjectPermission({
      actor,
      projectId: target.projectId
    });
    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new PermissionDeniedError({ message: "User has insufficient privileges" });
    }
  }

  private async assertProjectMembers({ orgId, projectId }: TApprovalScopeTarget, named: TApprovalApprover[]) {
    const userIds = [...new Set(named.filter(({ type }) => type === ApproverType.User).map(({ id }) => id))];
    if (userIds.length === 0) return;

    const members = await this.deps.membershipService.listMembers(
      { scope: AccessScope.Project, orgId, projectId },
      { actorType: ActorType.USER }
    );
    const memberUserIds = new Set(members.map((member) => member.actor.id));
    const notInProject = userIds.filter((id) => !memberUserIds.has(id));
    if (notInProject.length > 0) {
      throw new RuleViolationError({
        message: `Some users are not members of the project: ${notInProject.join(", ")}`
      });
    }
  }

  async assertCanBeNamed(
    policyType: string,
    target: TApprovalScopeTarget,
    { approvers, bypassers }: { approvers: TApprovalApprover[]; bypassers: TApprovalApprover[] }
  ): Promise<void> {
    if (!target.scopeId) await this.assertProjectMembers(target, [...approvers, ...bypassers]);

    const rules = this.findType(policyType)?.approvers;
    if (!rules) return;

    for (const [as, named] of [
      ["approver", approvers],
      ["bypasser", bypassers]
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const active = named.length ? await rules.filterActiveApprovers({ ...target, approvers: named }) : [];
      const activeKeys = new Set(active.map(({ type, id }) => `${type}:${id}`));
      const ineligible = named.filter(({ type, id }) => !activeKeys.has(`${type}:${id}`));
      if (ineligible.length > 0) {
        throw new RuleViolationError({
          message:
            // eslint-disable-next-line no-await-in-loop
            (await rules.describeIneligible?.({
              projectId: target.projectId,
              scopeId: target.scopeId,
              ineligible,
              as
            })) ?? `These ${as}s don't have the access this policy needs: ${ineligible.map(({ id }) => id).join(", ")}`
        });
      }
    }
  }

  // The default treats an empty bypasser list as everybody; a type reading it another way supplies its own rule.
  async isBreakGlassEligible(args: {
    request: TApprovalRequestView;
    policy: ApprovalPolicy;
    actor: TApprovalActor;
    getUserGroupIds: () => Promise<Set<string>>;
  }): Promise<boolean> {
    const type = this.findType(args.policy.type);
    if (type?.features?.breakGlass) {
      return type.features.breakGlass.isEligible({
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

  static assertConstraints(type: TApprovalType, policy: TApprovalPolicyView, requestData: unknown): void {
    const check = type.policy.validate(policy, requestData);
    if (!check.valid) {
      throw new RuleViolationError({
        message: check.errors ? `Policy constraints not met: ${check.errors.join("; ")}` : "Policy constraints not met"
      });
    }
  }

  // Emits in the caller's transaction, so the outbox row commits or rolls back with the change it reports.
  async emitWithin(
    tx: TTransaction,
    event: ApprovalNotificationEvent | ApprovalRequestClosure,
    requests: ApprovalRequest[]
  ): Promise<void> {
    const events = requests.flatMap(
      (request) => this.findType(request.type)?.messages?.event?.({ event, request: request.toJSON() }) ?? []
    );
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
    return this.deps.notificationService.notify({
      ...args,
      approvers: args.approvers ?? [],
      type: this.type(args.request.type)
    });
  }

  // Nothing waits on it, so it logs instead of throwing. Reads the primary: the request may have been created and
  // decided moments ago, before a replica has it.
  async notifyApprovedActionFailed(request: { id: string; type: string }, failureReason: string): Promise<void> {
    try {
      const stored = await this.deps.stores.approvalRequestStore.findById(request.id, PRIMARY);
      if (!stored) return;
      await this.notify({
        event: ApprovalNotificationEvent.ApprovedActionFailed,
        request: stored.toJSON(),
        approvers: stored.allApprovers(),
        failureReason
      });
    } catch (err) {
      logger.error(
        err,
        `Failed to notify that an approved action failed [requestId=${request.id}] [type=${request.type}]`
      );
    }
  }

  reportFailureOf(request: { id: string; type: string }): TReportApprovedActionFailure {
    return (failureReason) => this.notifyApprovedActionFailed(request, failureReason);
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

  // Includes pending group members, like approver lists always have.
  async listGroupMemberIds(groupIds: string[]): Promise<Map<string, string[]>> {
    if (!groupIds.length) return new Map();
    return this.deps.groupMemberService.listUserIdsByGroupIds(groupIds);
  }

  async countGroupMembers(groupIds: string[]): Promise<Map<string, number>> {
    if (!groupIds.length) return new Map();
    const members = await this.deps.groupMemberService.listUserIdsByGroupIds(groupIds);
    return new Map(groupIds.map((groupId) => [groupId, members.get(groupId)?.length ?? 0]));
  }
}
