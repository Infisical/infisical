import { Actor, TPrincipalActor } from "@app/domains/lib/actor-context";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { Membership, TMembershipScope } from "../../models/membership";
import { Role } from "../../models/role";
import { TAccessControlStores, TOrgActors, TProjectResourceActors } from "../dependencies";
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

// What a scope owner may do inside its own transaction: write membership rows atomically with its own write (an org
// and its creator's membership, an org exit and the legacy cleanup it does in the same transaction). No network, no
// cache. Custom role slugs must already be resolved (customRoleIds), since resolving reads outside the transaction.
export type TMembershipsTransaction = {
  // Read in the transaction, so it sees what the caller wrote moments ago.
  findMember(scope: TMembershipScope, actor: Actor): Promise<Membership | null>;
  addMembers(input: TAddMembersInput): Promise<TAddMembersResult>;
  // Custom roles of a scope created in the same transaction (a project and its template's roles). Returns them stored.
  createRoles(roles: Role[]): Promise<Role[]>;
  changeMembership(input: TChangeMembershipInput): Promise<TChangeMembershipResult>;
  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult>;
  revokeProjectAccessInOrgs(input: TRevokeProjectAccessInput): Promise<TRemoveMembersResult>;
  // Resource memberships (applications, signers, PAM folders) under these projects, for actors leaving them. No event:
  // the project-level removal the caller makes is the one consumers hear about.
  removeResourceMembershipsInProjects(input: TProjectResourceActors): Promise<TRemoveMembersResult>;
  // The actors' resource memberships anywhere in the orgs' projects, emitting nothing (like the projects variant).
  removeResourceMembershipsInOrgs(input: TOrgActors): Promise<TRemoveMembersResult>;
  removeFromOrgOwnedGroups(input: TOrgActors): Promise<void>;
  replaceAttributes(input: {
    orgId: string;
    actor: TPrincipalActor;
    attributes: { key: string; value: string }[];
  }): Promise<void>;
  deleteAttributes(input: { orgId: string; actor: TPrincipalActor }): Promise<void>;
  lockAndFindActorsWithOrgAccess(
    input: TOrgAccessCheckInput
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // Every membership of the scope, whatever the actor, with no event: for a scope that is itself being deleted, whose
  // own event covers it.
  removeAllInScope(scope: TMembershipScope): Promise<void>;
  // Takes the org-access locks, then refuses users and identities that no longer hold active access to the scope's org,
  // with the message a project add gives.
  assertActiveOrgAccess(input: { scope: TMembershipScope; actors: Actor[]; rootOrgId: string }): Promise<void>;
  // The same locks without the recheck, for a removal that takes the actors out whatever they reach.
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
