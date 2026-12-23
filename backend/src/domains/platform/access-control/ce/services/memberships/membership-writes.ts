import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TEventEmitterTransaction, TEventInput } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { Membership, TCustomRoleIds, TMembershipScope } from "../../models/membership";
import { TRoleInput } from "../../models/role-assignment";
import { TAccessControlStores, TAdminCountScope, TOrgActors, TRoleHolderRule } from "../dependencies";
import { TDeletedPrivilegeGrantsReporter } from "../helpers/deleted-privilege-grants";
import { buildOrgMembershipRemovedEvents, ScopedMembershipRemovedEvent } from "../helpers/membership-events";

// A role the scope must keep a holder for, and the refusal if it wouldn't. Counted under the last-admin lock. The
// scope's owner says who counts as a holder and when the rule applies.
export type TRetainRole = {
  role: string;
  scope: TAdminCountScope;
  holders: TRoleHolderRule;
  // For an owner whose holders also need something Access Control doesn't know about (PKI resource Admins need a live
  // Product role), judged before the write. Only holders judged able to act keep the role held, and a changing holder
  // counts as lost unless judged unable to act, so a holder promoted after the judgement can only refuse a change,
  // never allow one.
  judgedHolders?: { canAct: string[]; cannotAct: string[] };
  // "always": the scope must have a holder after the change. "when-losing-a-holder": a change that touches no live
  // holder passes even if the scope already has none.
  enforced: "always" | "when-losing-a-holder";
  refusal: string;
};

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
  // For an actor already in the scope. Defaults to skip.
  ifAlreadyMember?: "skip" | "refuse";
  // Project and resource scopes: rechecks active org access under the org-access locks, so a concurrent removal is
  // caught here or by the reconcile.
  parentAccess?: { rootOrgId: string };
};

export type TAddMembersResult = { added: Membership[] };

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
  // False when the caller's own event already covers this removal (an org exit's event covers its sub-orgs).
  emitRemovalEvent?: boolean;
} & ({ actors: Actor[]; membershipIds?: never } | { membershipIds: string[]; actors?: never });

// Includes projects pending deletion, so a restore can't bring the grants back.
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

const lastAdminLockKey = (scope: TAdminCountScope): string => {
  if (scope.scope === "org") return scope.orgId;
  if (scope.scope === "project") return scope.projectId;
  return `${scope.resourceType}:${scope.resourceId}`;
};

const assertWillRetainRole = async (
  stores: TAccessControlStores,
  { role, scope, holders, judgedHolders, enforced, refusal }: TRetainRole,
  changingMembershipIds: string[]
) => {
  await stores.accessControlLocks.lastAdmin(scope.scope, lastAdminLockKey(scope));
  const remaining = await stores.membershipStore.countLiveRoleHolders({
    scope,
    role,
    holders,
    excludeMembershipIds: changingMembershipIds,
    onlyMembershipIds: judgedHolders?.canAct
  });
  if (remaining > 0) return;
  if (enforced === "when-losing-a-holder") {
    const changing = await stores.membershipStore.countLiveRoleHolders({
      scope,
      role,
      holders,
      excludeMembershipIds: judgedHolders?.cannotAct,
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
  if (!candidates.length) return { added: [] };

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
  return { added };
};

// Lock order every writer takes: last-admin lock (when a role must stay held), then the row. What it returns is the
// committed state, not what the caller read earlier.
export const changeMembership = async (
  stores: TAccessControlStores,
  { membershipId, roles, isActive, accept, mustRetainRole }: TChangeMembershipInput
): Promise<TChangeMembershipResult> => {
  if (mustRetainRole) {
    const { scope } = mustRetainRole;
    await stores.accessControlLocks.lastAdmin(scope.scope, lastAdminLockKey(scope));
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

export type TRemovalEffects = {
  events: TEventEmitterTransaction;
  deletedGrants: TDeletedPrivilegeGrantsReporter;
};

export const removeMembers = async (
  stores: TAccessControlStores,
  { events, deletedGrants }: TRemovalEffects,
  { scope, actors, membershipIds, mustRetainRole, emitRemovalEvent = true }: TRemoveMembersInput
): Promise<TRemoveMembersResult> => {
  const memberships = membershipIds
    ? await stores.membershipStore.findByIds(scope, membershipIds)
    : await stores.membershipStore.findByActors(scope, actors);
  if (!memberships.length) return { removed: [] };
  const ids = memberships.map((membership) => membership.id);

  if (mustRetainRole) await assertWillRetainRole(stores, mustRetainRole, ids);

  // A row gone since the read was removed by someone else: leave its privileges alone.
  const present = new Set(await stores.membershipStore.lockByIds(ids));
  const removed = memberships.filter((membership) => present.has(membership.id));
  const deletedGrantIds: string[] = [];
  for (const membership of removed) {
    // eslint-disable-next-line no-await-in-loop
    const { grantIds } = await stores.privilegeStore.deleteForActorInScope({ scope, actor: membership.actor });
    deletedGrantIds.push(...grantIds);
  }
  await stores.membershipStore.deleteByIds(removed.map((membership) => membership.id));

  await deletedGrants.report(deletedGrantIds);

  const removalEventsToEmit = emitRemovalEvent ? removalEvents(scope, removed) : [];
  if (removalEventsToEmit.length) await events.emit(removalEventsToEmit);
  return { removed };
};

// Removes project memberships and privileges only. Resource memberships and other domains' rows are the caller's job.
export const revokeProjectAccessInOrgs = async (
  stores: TAccessControlStores,
  deletedGrants: TDeletedPrivilegeGrantsReporter,
  { orgIds, userIds, identityIds }: TRevokeProjectAccessInput
): Promise<TRemoveMembersResult> => {
  const removed = await stores.membershipStore.deleteProjectMembershipsInOrgs({ orgIds, userIds, identityIds });
  const { grantIds } = await stores.privilegeStore.deleteForActorsInOrgs({ orgIds, userIds, identityIds });
  await deletedGrants.report(grantIds);
  return { removed };
};

// Takes the org-access locks, then returns who still reaches the org. A concurrent grant is caught here or by its own
// check.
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
