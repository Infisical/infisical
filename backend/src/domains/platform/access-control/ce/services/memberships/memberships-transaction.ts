import { Actor, TPrincipalActor } from "@app/domains/lib/actor-context";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { Membership, TMembershipScope } from "../../models/membership";
import { Role, TRoleChanges, TRoleOwner } from "../../models/role";
import {
  TAccessControlStores,
  TActorAttribute,
  TOrgActors,
  TPrincipalReach,
  TPrincipalScope,
  TProjectResourceActors
} from "../dependencies";
import {
  addMembers,
  assertParentAccess,
  changeMembership,
  lockAndFindActorsWithOrgAccess,
  removeMembers,
  revokeProjectAccessInOrgs,
  TAddMembersInput,
  TAddMembersResult,
  TChangeMembershipInput,
  TChangeMembershipResult,
  TRemoveMembersInput,
  TRemoveMembersResult,
  TRevokeProjectAccessInput
} from "./membership-writes";

export type TOrgAccessCheckInput = { orgId: string; rootOrgId: string; userIds: string[]; identityIds: string[] };

// What a scope owner can do inside its own transaction. No network, no cache. Resolve custom role slugs first
// (customRoleIds): resolving reads outside the transaction.
export type TMembershipsTransaction = {
  // Reads in the transaction, so it sees the caller's own writes.
  findMember(scope: TMembershipScope, actor: Actor): Promise<Membership | null>;
  // The scope's memberships among these ids, ordered by id, read in the transaction. Missing ids are left out.
  findMembersByIds(
    scope: TMembershipScope,
    ids: string[],
    filter?: { actorType?: Actor["type"] }
  ): Promise<Membership[]>;
  // As membershipService.findPrincipalsInScopes, read in the transaction, so a prune sees the removal it follows.
  findPrincipalsInScopes(input: { scopes: TPrincipalScope[] }): Promise<TPrincipalReach[]>;
  // How many of these orgs the user holds an accepted, active org row of its own in.
  countAcceptedUserOrgs(input: { userId: string; orgIds: string[] }): Promise<number>;
  addMembers(input: TAddMembersInput): Promise<TAddMembersResult>;
  // For a scope created in the same transaction (a new project's template roles), or a project template applying its
  // roles to a linked project.
  createRoles(roles: Role[]): Promise<Role[]>;
  // Read in the transaction, so a caller sees its own writes.
  listMembers(scope: TMembershipScope): Promise<Membership[]>;
  listRoles(owner: TRoleOwner): Promise<Role[]>;
  // Changes custom roles in place, so memberships holding them keep them. Rules are rechecked as roleService.updateRole
  // does. A role the owner doesn't have is skipped.
  changeRoles(owner: TRoleOwner, changes: { roleId: string; changes: TRoleChanges }[]): Promise<Role[]>;
  changeMembership(input: TChangeMembershipInput): Promise<TChangeMembershipResult>;
  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult>;
  revokeProjectAccessInOrgs(input: TRevokeProjectAccessInput): Promise<TRemoveMembersResult>;
  // No event: the caller's project-level removal is the one consumers hear about.
  removeResourceMembershipsInProjects(input: TProjectResourceActors): Promise<TRemoveMembersResult>;
  // No event either.
  removeResourceMembershipsInOrgs(input: TOrgActors): Promise<TRemoveMembersResult>;
  removeFromOrgOwnedGroups(input: TOrgActors): Promise<void>;
  // Returns the attributes it wrote, with their ids.
  replaceAttributes(input: {
    orgId: string;
    actor: TPrincipalActor;
    attributes: { key: string; value: string }[];
  }): Promise<TActorAttribute[]>;
  deleteAttributes(input: { orgId: string; actor: TPrincipalActor }): Promise<void>;
  lockAndFindActorsWithOrgAccess(
    input: TOrgAccessCheckInput
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // For a scope being deleted. No event: the scope's own event covers it.
  removeAllInScope(scope: TMembershipScope): Promise<void>;
  // Takes the org-access locks, then refuses actors without active org access, with the project-add message.
  assertActiveOrgAccess(input: { scope: TMembershipScope; actors: Actor[]; rootOrgId: string }): Promise<void>;
  // Same locks, no recheck. For removals.
  lockOrgAccess(input: { rootOrgId: string; actorIds: string[] }): Promise<void>;
  // Deletes the actors' privileges in the orgs' projects they no longer reach, for a member who left a group. Hold the
  // actors' org-access locks first, so a project or group add at the same time commits before the check or after it.
  reapUnreachablePrivilegesInOrgs(input: TOrgActors): Promise<number>;
};

export class MembershipsTransaction implements TMembershipsTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly tx: TTransaction
  ) {}

  findMember(scope: TMembershipScope, actor: Actor) {
    return this.transactionRunner.run(async ({ stores }) => {
      const [membership] = await stores.membershipStore.findByActors(scope, [actor]);
      return membership ?? null;
    });
  }

  findMembersByIds(scope: TMembershipScope, ids: string[], filter: { actorType?: Actor["type"] } = {}) {
    return this.transactionRunner.run(({ stores }) => stores.membershipStore.findByIds(scope, ids, filter));
  }

  findPrincipalsInScopes({ scopes }: { scopes: TPrincipalScope[] }) {
    return this.transactionRunner.run(async ({ stores }) =>
      scopes.length ? stores.membershipStore.findPrincipalsInScopes(scopes) : []
    );
  }

  countAcceptedUserOrgs(input: { userId: string; orgIds: string[] }) {
    return this.transactionRunner.run(({ stores }) => stores.membershipStore.countAcceptedUserOrgs(input));
  }

  addMembers(input: TAddMembersInput) {
    return this.transactionRunner.run(({ stores }) => addMembers(stores, input));
  }

  createRoles(roles: Role[]) {
    return this.transactionRunner.run(async ({ stores }) => {
      const created: Role[] = [];
      for (const role of roles) {
        // eslint-disable-next-line no-await-in-loop
        created.push(await stores.roleStore.insert(role));
      }
      return created;
    });
  }

  listMembers(scope: TMembershipScope) {
    return this.transactionRunner.run(({ stores }) => stores.membershipStore.listByScope(scope, {}));
  }

  listRoles(owner: TRoleOwner) {
    return this.transactionRunner.run(({ stores }) => stores.roleStore.listByOwner(owner));
  }

  changeRoles(owner: TRoleOwner, changes: { roleId: string; changes: TRoleChanges }[]) {
    return this.transactionRunner.run(async ({ stores }) => {
      const saved: Role[] = [];
      for (const { roleId, changes: roleChanges } of changes) {
        // eslint-disable-next-line no-await-in-loop
        const role = await stores.roleStore.findById(owner, roleId);
        if (role) {
          role.change(roleChanges);
          // eslint-disable-next-line no-await-in-loop
          saved.push(await stores.roleStore.save(role));
        }
      }
      return saved;
    });
  }

  changeMembership(input: TChangeMembershipInput) {
    return this.transactionRunner.run(({ stores }) => changeMembership(stores, input));
  }

  removeMembers(input: TRemoveMembersInput) {
    return this.transactionRunner.run(({ stores }) =>
      removeMembers(stores, this.eventEmitterService.within(this.tx), input)
    );
  }

  revokeProjectAccessInOrgs(input: TRevokeProjectAccessInput) {
    return this.transactionRunner.run(({ stores }) => revokeProjectAccessInOrgs(stores, input));
  }

  removeResourceMembershipsInProjects(input: TProjectResourceActors) {
    return this.transactionRunner.run(async ({ stores }) => ({
      removed: await stores.membershipStore.deleteResourceMembershipsInProjects(input)
    }));
  }

  removeResourceMembershipsInOrgs(input: TOrgActors) {
    return this.transactionRunner.run(async ({ stores }) => ({
      removed: await stores.membershipStore.deleteResourceMembershipsInOrgs(input)
    }));
  }

  removeFromOrgOwnedGroups(input: TOrgActors) {
    return this.transactionRunner.run(({ stores }) => stores.groupMemberStore.removeFromGroupsOwnedByOrgs(input));
  }

  replaceAttributes(input: { orgId: string; actor: TPrincipalActor; attributes: { key: string; value: string }[] }) {
    return this.transactionRunner.run(({ stores }) => stores.identityAttributeStore.replace(input));
  }

  deleteAttributes(input: { orgId: string; actor: TPrincipalActor }) {
    return this.transactionRunner.run(({ stores }) => stores.identityAttributeStore.deleteForActor(input));
  }

  removeAllInScope(scope: TMembershipScope) {
    return this.transactionRunner.run(async ({ stores }) => {
      const memberships = await stores.membershipStore.listByScope(scope, {});
      await stores.membershipStore.deleteByIds(memberships.map((membership) => membership.id));
    });
  }

  assertActiveOrgAccess({ scope, actors, rootOrgId }: { scope: TMembershipScope; actors: Actor[]; rootOrgId: string }) {
    return this.transactionRunner.run(({ stores }) => assertParentAccess(stores, scope, actors, rootOrgId));
  }

  lockOrgAccess(input: { rootOrgId: string; actorIds: string[] }) {
    return this.transactionRunner.run(({ stores }) => stores.accessControlLocks.orgAccess(input));
  }

  reapUnreachablePrivilegesInOrgs(input: TOrgActors) {
    return this.transactionRunner.run(({ stores }) => stores.privilegeStore.deleteUnreachableForActorsInOrgs(input));
  }

  lockAndFindActorsWithOrgAccess(input: TOrgAccessCheckInput) {
    return this.transactionRunner.run(({ stores }) => lockAndFindActorsWithOrgAccess(stores, input));
  }
}
