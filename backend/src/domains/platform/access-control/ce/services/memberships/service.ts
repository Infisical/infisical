import { RESOURCE_SCOPE, AccessScope } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { ActorRef } from "../../models/actor-ref";
import { Membership, TCustomRoleIds, TMembershipScope } from "../../models/membership";
import { TRoleInput } from "../../models/role-assignment";
import { TAccessControlStores, TGrantStore, TMembershipStore, TRoleOwner } from "../dependencies";
import {
  addMembers,
  changeMembership,
  removeMembers,
  TAddMembersInput,
  TAddMembersResult,
  TChangeMembershipInput,
  TRemoveMembersInput,
  TRemoveMembersResult
} from "./membership-writes";
import { MembershipsTransaction, TMembershipsTransaction } from "./memberships-transaction";

// What the scope owner's plan allows. Passed as values: Access Control never reads the plan.
export type TMembershipPlanFlags = { customRoles: boolean; temporaryAccess: boolean };

export type TResolveMembershipRolesInput = {
  scope: TMembershipScope;
  actor: ActorRef;
  roles: TRoleInput[];
  // Slugs the owner treats as its own built-in roles; any other slug is a custom role of the scope.
  builtInRoles: readonly string[];
  plan: TMembershipPlanFlags;
};

export type TAddMembersRequest = Omit<TAddMembersInput, "customRoleIds"> & {
  builtInRoles: readonly string[];
  plan: TMembershipPlanFlags;
};

export type TChangeMembershipRequest = Omit<TChangeMembershipInput, "roles"> & {
  roles?: TRoleInput[];
  builtInRoles?: readonly string[];
  plan?: TMembershipPlanFlags;
};

export type TMembershipService = {
  // Checks the roles against the membership rules and the plan, then resolves custom role slugs to their ids. Call it
  // before a transaction that writes through within(tx).
  resolveRoles(input: TResolveMembershipRolesInput): Promise<TCustomRoleIds>;
  addMembers(input: TAddMembersRequest): Promise<TAddMembersResult>;
  changeMembership(input: TChangeMembershipRequest): Promise<void>;
  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult>;
  getMember(scope: TMembershipScope, actor: ActorRef): Promise<Membership | null>;
  listMembers(scope: TMembershipScope, filter?: { actorType?: ActorRef["type"] }): Promise<Membership[]>;
  within(tx: TTransaction): TMembershipsTransaction;
};

const RBAC_REFUSAL: Record<ActorRef["label"], string> = {
  User: "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role.",
  Identity:
    "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles.",
  Group:
    "Failed to assign custom role to group due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
};

const roleOwnerOf = (scope: TMembershipScope): TRoleOwner =>
  scope.scope === AccessScope.Organization || scope.scope === RESOURCE_SCOPE
    ? { orgId: scope.orgId }
    : { projectId: scope.projectId };

export class MembershipService implements TMembershipService {
  constructor(
    private readonly membershipStore: TMembershipStore,
    private readonly grantStore: TGrantStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  async resolveRoles({
    scope,
    actor,
    roles,
    builtInRoles,
    plan
  }: TResolveMembershipRolesInput): Promise<TCustomRoleIds> {
    Membership.assertValidRoles(actor, roles);
    if (!plan.temporaryAccess && roles.some((role) => role.isTemporary)) {
      throw new RuleViolationError({
        message: "Temporary access is not available on your current plan. Please upgrade to continue."
      });
    }
    const builtIn = new Set(builtInRoles);
    const customSlugs = [...new Set(roles.map((role) => role.role).filter((slug) => !builtIn.has(slug)))];
    if (!customSlugs.length) return new Map();
    if (!plan.customRoles) throw new RuleViolationError({ message: RBAC_REFUSAL[actor.label] });

    const customRoles = await this.grantStore.findRolesBySlugs({ owner: roleOwnerOf(scope), slugs: customSlugs });
    if (customRoles.length !== customSlugs.length) {
      throw new EntityNotFoundError({ message: "One or more custom roles not found" });
    }
    return new Map(customRoles.map((role) => [role.slug, role.id]));
  }

  async addMembers({ builtInRoles, plan, ...input }: TAddMembersRequest): Promise<TAddMembersResult> {
    if (!input.actors.length) return { added: [], alreadyMembers: [] };
    const customRoleIds = await this.resolveRoles({
      scope: input.scope,
      actor: input.actors[0],
      roles: input.roles,
      builtInRoles,
      plan
    });
    return this.transactionRunner.run(({ stores }) => addMembers(stores, { ...input, customRoleIds }));
  }

  async changeMembership({ roles, builtInRoles = [], plan, ...input }: TChangeMembershipRequest): Promise<void> {
    let resolved: TChangeMembershipInput["roles"];
    if (roles) {
      const membership = await this.membershipStore.findById(input.membershipId);
      if (!membership) {
        throw new EntityNotFoundError({ message: `Membership with ID '${input.membershipId}' not found` });
      }
      const customRoleIds = await this.resolveRoles({
        scope: membership.membershipScope,
        actor: membership.actorRef,
        roles,
        builtInRoles,
        plan: plan ?? { customRoles: false, temporaryAccess: false }
      });
      resolved = { roles, customRoleIds };
    }
    await this.transactionRunner.run(({ stores }) => changeMembership(stores, { ...input, roles: resolved }));
  }

  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult> {
    return this.transactionRunner.run(({ stores, tx }) =>
      removeMembers(stores, this.eventEmitterService.within(tx), input)
    );
  }

  async getMember(scope: TMembershipScope, actor: ActorRef): Promise<Membership | null> {
    const [membership] = await this.membershipStore.findByActors(scope, [actor]);
    return membership ?? null;
  }

  listMembers(scope: TMembershipScope, filter: { actorType?: ActorRef["type"] } = {}): Promise<Membership[]> {
    return this.membershipStore.listByScope(scope, filter);
  }

  within(tx: TTransaction): TMembershipsTransaction {
    return new MembershipsTransaction(this.transactionRunner.within(tx), this.eventEmitterService, tx);
  }
}
