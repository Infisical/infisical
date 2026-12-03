import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TEventEmitterTransaction, TEventInput } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { Membership, TCustomRoleIds, TMembershipScope } from "../../models/membership";
import { TRoleInput } from "../../models/role-assignment";
import { TAccessControlStores, TAdminCountScope, TOrgActors } from "../dependencies";
import { buildOrgMembershipRemovedEvents, ScopedMembershipRemovedEvent } from "../helpers/membership-events";

// A role the scope must keep held after the change, and the refusal when it wouldn't. The owner decides what the
// role means (an org's or a product's admin); Access Control counts it under the last-admin lock.
export type TRetainRole = { role: string; scope: TAdminCountScope; refusal: string };

export type TAddMembersInput = {
  scope: TMembershipScope;
  actors: Actor[];
  roles: TRoleInput[];
  customRoleIds: TCustomRoleIds;
  // Org memberships only.
  status?: OrgMembershipStatus | null;
  // By actor id, for invited users.
  inviteEmails?: ReadonlyMap<string, string>;
  // False adds the new memberships deactivated. Existing ones are left as they are.
  isActive?: boolean;
  // What to do with an actor that already has a membership in the scope. Defaults to skipping it.
  ifAlreadyMember?: "skip" | "refuse";
  // Project and resource scopes: users and identities must still hold active org access, checked under the
  // org-access locks so a removal at the same time is caught here or by the reconcile, never neither.
  parentAccess?: { rootOrgId: string };
};

export type TAddMembersResult = { added: Membership[]; alreadyMembers: Actor[] };

export type TChangeMembershipInput = {
  membershipId: string;
  roles?: { roles: TRoleInput[]; customRoleIds: TCustomRoleIds };
  isActive?: boolean;
  accept?: boolean;
  mustRetainRole?: TRetainRole;
};

export type TChangeMembershipResult = { wasActive: boolean; membership: Membership };

export type TRemoveMembersInput = {
  scope: TMembershipScope;
  mustRetainRole?: TRetainRole;
  // False when the caller emits an event that already covers this removal: an org exit's event covers its sub-orgs,
  // which the reconcile consumer expands.
  emitRemovalEvent?: boolean;
} & ({ actors: Actor[]; membershipIds?: never } | { membershipIds: string[]; actors?: never });

// Every project of the orgs, those pending deletion included, so restoring one can't bring an actor's grants back.
export type TRevokeProjectAccessInput = TOrgActors;

export type TRemoveMembersResult = { removed: Membership[] };

const lostAccessMessage = (lost: string[]) =>
  `${lost.map((id) => `'${id}'`).join(", ")} ${
    lost.length === 1 ? "is" : "are"
  } no longer an active member of this organization, so access was not granted.`;

export const assertParentAccess = async (
  stores: TAccessControlStores,
  scope: TMembershipScope,
  actors: Actor[],
  rootOrgId: string
) => {
  const userIds = actors.filter((actor) => actor.type === ActorType.USER).map((actor) => actor.id);
  const identityIds = actors.filter((actor) => actor.type === ActorType.IDENTITY).map((actor) => actor.id);
  if (!userIds.length && !identityIds.length) return;

  await stores.accessControlLocks.orgAccess({ rootOrgId, actorIds: [...userIds, ...identityIds] });
  const withAccess = await stores.membershipStore.findActorsWithActiveOrgAccess({
    orgId: scope.orgId,
    userIds,
    identityIds
  });
  const lost = [
    ...userIds.filter((id) => !withAccess.userIds.has(id)),
    ...identityIds.filter((id) => !withAccess.identityIds.has(id))
  ];
  if (lost.length) throw new RuleViolationError({ message: lostAccessMessage(lost) });
};

// Org: the scope must keep at least one holder. Project: a change that touches no live holder passes even in a scope
// that already has none, the rule assertWillRetainProjectAdmin has always applied.
const assertWillRetainRole = async (
  stores: TAccessControlStores,
  { role, scope, refusal }: TRetainRole,
  changingMembershipIds: string[]
) => {
  await stores.accessControlLocks.lastAdmin(scope.scope, scope.scope === "org" ? scope.orgId : scope.projectId);
  const remaining = await stores.membershipStore.countLiveRoleHolders({
    scope,
    role,
    excludeMembershipIds: changingMembershipIds
  });
  if (remaining > 0) return;
  if (scope.scope === "project") {
    const changing = await stores.membershipStore.countLiveRoleHolders({
      scope,
      role,
      onlyMembershipIds: changingMembershipIds
    });
    if (!changing) return;
  }
  throw new RuleViolationError({ message: refusal });
};

export const addMembers = async (
  stores: TAccessControlStores,
  {
    scope,
    actors,
    roles,
    customRoleIds,
    status,
    inviteEmails,
    isActive,
    ifAlreadyMember = "skip",
    parentAccess
  }: TAddMembersInput
): Promise<TAddMembersResult> => {
  const existing = await stores.membershipStore.findByActors(scope, actors);
  const alreadyMembers = actors.filter((actor) => existing.some((membership) => membership.actor.equals(actor)));
  if (alreadyMembers.length && ifAlreadyMember === "refuse") {
    throw new RuleViolationError({ message: `${alreadyMembers[0].label} is already a member` });
  }
  const candidates = actors.filter((actor) => !alreadyMembers.some((member) => member.equals(actor)));
  if (!candidates.length) return { added: [], alreadyMembers };

  if (parentAccess && scope.scope !== AccessScope.Organization) {
    await assertParentAccess(stores, scope, candidates, parentAccess.rootOrgId);
  }

  const added: Membership[] = [];
  for (const actor of candidates) {
    const membership = Membership.create({
      scope,
      actor,
      roles,
      customRoleIds,
      status,
      inviteEmail: inviteEmails?.get(actor.id) ?? null,
      isActive
    });
    // eslint-disable-next-line no-await-in-loop
    await stores.membershipStore.insert(membership);
    added.push(membership);
  }
  return { added, alreadyMembers };
};

// Locks the row first (after the last-admin lock when a role must stay held, the order every writer takes), so the
// state it reports and changes is the committed one, not what a caller read before.
export const changeMembership = async (
  stores: TAccessControlStores,
  { membershipId, roles, isActive, accept, mustRetainRole }: TChangeMembershipInput
): Promise<TChangeMembershipResult> => {
  if (mustRetainRole) {
    const { scope } = mustRetainRole;
    await stores.accessControlLocks.lastAdmin(scope.scope, scope.scope === "org" ? scope.orgId : scope.projectId);
  }
  const [present] = await stores.membershipStore.lockByIds([membershipId]);
  const membership = present ? await stores.membershipStore.findById(membershipId) : null;
  if (!membership) throw new EntityNotFoundError({ message: `Membership with ID '${membershipId}' not found` });
  const wasActive = membership.isActive;

  if (roles) membership.changeRoles(roles.roles, roles.customRoleIds);
  if (isActive === true) membership.activate();
  if (isActive === false) membership.deactivate();
  if (accept) membership.accept();

  if (mustRetainRole && !membership.holdsPermanently(mustRetainRole.role)) {
    await assertWillRetainRole(stores, mustRetainRole, [membership.id]);
  }
  const saved = await stores.membershipStore.save(membership);
  return { wasActive, membership: saved };
};

const removalEvents = (scope: TMembershipScope, removed: Membership[]): TEventInput[] => {
  if (scope.scope === AccessScope.Organization) {
    const actors = removed
      .map((membership) => membership.actor)
      .filter((actor) => !actor.isGroup)
      .map((actor) => ({ actorType: actor.type as ActorType.USER | ActorType.IDENTITY, actorId: actor.id }));
    return actors.length ? buildOrgMembershipRemovedEvents({ orgId: scope.orgId, actors }) : [];
  }
  return removed.map((membership) =>
    ScopedMembershipRemovedEvent.build({
      membershipId: membership.id,
      scope: scope.scope,
      orgId: scope.orgId,
      projectId: scope.projectId,
      resourceType: membership.resourceType,
      resourceId: membership.resourceId,
      actorType: membership.actor.type,
      actorId: membership.actor.id
    })
  );
};

export const removeMembers = async (
  stores: TAccessControlStores,
  events: TEventEmitterTransaction,
  { scope, actors, membershipIds, mustRetainRole, emitRemovalEvent = true }: TRemoveMembersInput
): Promise<TRemoveMembersResult> => {
  const memberships = membershipIds
    ? await stores.membershipStore.findByIds(scope, membershipIds)
    : await stores.membershipStore.findByActors(scope, actors);
  if (!memberships.length) return { removed: [] };
  const ids = memberships.map((membership) => membership.id);

  if (mustRetainRole) await assertWillRetainRole(stores, mustRetainRole, ids);

  // A row gone since the read was removed by someone else, or re-added under a new id: leave its privileges alone.
  const present = new Set(await stores.membershipStore.lockByIds(ids));
  const removed = memberships.filter((membership) => present.has(membership.id));
  for (const membership of removed) {
    // eslint-disable-next-line no-await-in-loop
    await stores.privilegeStore.deleteForActorInScope({ scope, actor: membership.actor });
  }
  await stores.membershipStore.deleteByIds(removed.map((membership) => membership.id));

  const removalEventsToEmit = emitRemovalEvent ? removalEvents(scope, removed) : [];
  if (removalEventsToEmit.length) await events.emit(removalEventsToEmit);
  return { removed };
};

// What leaving the orgs' projects takes from Access Control: the actors' project memberships and their privileges in
// those projects. Resource memberships and the rows other domains hang off them stay with the caller.
export const revokeProjectAccessInOrgs = async (
  stores: TAccessControlStores,
  { orgIds, userIds, identityIds }: TRevokeProjectAccessInput
): Promise<TRemoveMembersResult> => {
  const removed = await stores.membershipStore.deleteProjectMembershipsInOrgs({ orgIds, userIds, identityIds });
  await stores.privilegeStore.deleteForActorsInOrgs({ orgIds, userIds, identityIds });
  return { removed };
};

// Takes the org-access locks (tenant, then each actor), then answers which actors still reach the org, so a grant at
// the same time is caught here or by its own check, never neither.
export const lockAndFindActorsWithOrgAccess = async (
  stores: TAccessControlStores,
  {
    orgId,
    rootOrgId,
    userIds,
    identityIds
  }: { orgId: string; rootOrgId: string; userIds: string[]; identityIds: string[] }
) => {
  await stores.accessControlLocks.orgAccess({ rootOrgId, actorIds: [...userIds, ...identityIds] });
  return stores.membershipStore.findActorsWithOrgAccess({ orgId, userIds, identityIds });
};
