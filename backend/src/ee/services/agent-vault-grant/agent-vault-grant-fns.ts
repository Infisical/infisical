import { Knex } from "knex";

import {
  AccessScope,
  RESOURCE_SCOPE,
  ResourceType,
  TableName,
  TemporaryPermissionMode,
  TMemberships
} from "@app/db/schemas";
import { TAgentVaultGrantResourceType } from "@app/domains/agent-vault/agent-vault/ce/module";
import { TemporaryAccess } from "@app/domains/platform/access-control/ce/module";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { ms } from "@app/lib/ms";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";

import { TAgentVaultAccessBundleActorRef } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";
import {
  agentVaultActorKey,
  resolveAgentVaultActorNames,
  TAgentVaultActorName,
  TAgentVaultActorNameDALs
} from "../agent-vault/agent-vault-actor-name-fns";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import { AgentVaultMemberType, AgentVaultResourceRole, TAgentVaultActorColumn } from "../agent-vault/agent-vault-enums";

export type TAgentVaultGrantActor = { actorColumn: TAgentVaultActorColumn; actorId: string };

export type TAgentVaultGrantActorIds = { userIds: string[]; groupIds: string[]; machineIdentityIds: string[] };

export const AGENT_VAULT_GRANTEE_ACTOR_TYPES = [
  AgentVaultMemberType.User,
  AgentVaultMemberType.Group,
  AgentVaultMemberType.MachineIdentity
];

// The membership rows that grant one bundle, service or skill. Nothing ties them to the resource, so deleting the
// resource has to delete them too.
export const agentVaultGrantScope = (
  projectId: string,
  resourceType: TAgentVaultGrantResourceType,
  resourceId: string
) => ({
  scope: RESOURCE_SCOPE as typeof RESOURCE_SCOPE,
  scopeProjectId: projectId,
  scopeResourceType: resourceType,
  scopeResourceId: resourceId
});

export const grantActorKey = ({ actorColumn, actorId }: TAgentVaultGrantActor) => `${actorColumn}:${actorId}`;

const ACTOR_TYPE_OF: Record<TAgentVaultActorColumn, AgentVaultMemberType> = {
  actorUserId: AgentVaultMemberType.User,
  actorIdentityId: AgentVaultMemberType.MachineIdentity,
  actorGroupId: AgentVaultMemberType.Group
};

const ACTOR_FIELD_OF: Record<TAgentVaultActorColumn, "userId" | "identityId" | "groupId"> = {
  actorUserId: "userId",
  actorIdentityId: "identityId",
  actorGroupId: "groupId"
};

export const grantActorRefOf = ({ actorColumn, actorId }: TAgentVaultGrantActor): TAgentVaultAccessBundleActorRef => ({
  type: ACTOR_TYPE_OF[actorColumn],
  id: actorId
});

export const toGrantActorRef = (row: TMemberships): TAgentVaultAccessBundleActorRef => {
  if (row.actorIdentityId) return { type: AgentVaultMemberType.MachineIdentity, id: row.actorIdentityId };
  if (row.actorGroupId) return { type: AgentVaultMemberType.Group, id: row.actorGroupId };
  return { type: AgentVaultMemberType.User, id: row.actorUserId ?? "" };
};

const toGrantMember = (row: TMemberships, expiresAt?: Date) => ({
  ...toGrantActorRef(row),
  grantedAt: row.createdAt,
  ...(expiresAt === undefined ? {} : { expiresAt })
});

export const liveAgentVaultGrantRoles = (conn: Knex, membership: string = TableName.Membership, now = new Date()) =>
  conn(TableName.MembershipRole)
    .whereRaw("?? = ??", [`${TableName.MembershipRole}.membershipId`, `${membership}.id`])
    .where((role) => {
      void role.where("isTemporary", false).orWhere("temporaryAccessEndTime", ">", now);
    })
    .select("membershipId");

export const liveAgentVaultGrantIds = (
  roles: Awaited<ReturnType<TMembershipRoleDALFactory["findRolesByMembershipIds"]>>,
  now = new Date()
) => new Set(roles.filter((role) => TemporaryAccess.restore(role).isActive(now)).map((role) => role.membershipId));

// actorName is for the audit body; the response schemas do not select it.
export const withGrantActorNames = <T extends TAgentVaultAccessBundleActorRef>(
  members: T[],
  nameByKey: Map<string, TAgentVaultActorName>
) => members.map((member) => ({ ...member, actorName: nameByKey.get(agentVaultActorKey(member)) }));

const byActorColumn = ({ userIds, groupIds, machineIdentityIds }: TAgentVaultGrantActorIds) =>
  [
    ["actorUserId", userIds],
    ["actorGroupId", groupIds],
    ["actorIdentityId", machineIdentityIds]
  ] as [TAgentVaultActorColumn, string[]][];

// Each actor a request names, once. Ids are lowercased because they're matched against stored rows by string, while
// Postgres matches a uuid in any case: an id sent in capitals would otherwise read as a different actor.
export const requestedGrantActors = (actorIds: TAgentVaultGrantActorIds) => {
  const requested = new Map<string, TAgentVaultGrantActor>();
  byActorColumn(actorIds).forEach(([actorColumn, ids]) => {
    ids.forEach((rawId) => {
      const actorId = rawId.toLowerCase();
      requested.set(grantActorKey({ actorColumn, actorId }), { actorColumn, actorId });
    });
  });
  return [...requested.values()];
};

const describeGrantActor = ({ actorColumn, actorId }: TAgentVaultGrantActor) => {
  if (actorColumn === "actorUserId") return `user '${actorId}'`;
  if (actorColumn === "actorIdentityId") return `machine identity '${actorId}'`;
  return `group '${actorId}'`;
};

const grantActorOf = (
  row: Pick<TMemberships, "actorUserId" | "actorIdentityId" | "actorGroupId">
): TAgentVaultGrantActor | null => {
  if (row.actorUserId) return { actorColumn: "actorUserId", actorId: row.actorUserId };
  if (row.actorIdentityId) return { actorColumn: "actorIdentityId", actorId: row.actorIdentityId };
  if (row.actorGroupId) return { actorColumn: "actorGroupId", actorId: row.actorGroupId };
  return null;
};

export type TAgentVaultGrantFnsDeps = {
  membershipDAL: Pick<
    TMembershipDALFactory,
    "find" | "findOne" | "insertMany" | "delete" | "transaction" | "lockProjectMembershipsForActors"
  >;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany" | "findRolesByMembershipIds">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find">;
} & TAgentVaultActorNameDALs;

// What a grant or revoke names: the resource, how to lock it, and what to call it in an error.
export type TAgentVaultGrantTarget = {
  projectId: string;
  resourceType: TAgentVaultGrantResourceType;
  resourceId: string;
  // "access bundle", "service" or "skill", as an error names it.
  resourceNoun: string;
  // Takes the resource's row lock, which serializes grants on it, and returns nothing once it is gone.
  lockResource: (tx: Knex) => Promise<unknown>;
  notFoundMessage: string;
};

type TGrantCleanup = (rows: TMemberships[], tx: Knex) => Promise<unknown>;

export const agentVaultGrantFnsFactory = ({
  membershipDAL,
  membershipRoleDAL,
  userGroupMembershipDAL,
  identityGroupMembershipDAL,
  userDAL,
  groupDAL,
  machineIdentityService
}: TAgentVaultGrantFnsDeps) => {
  // Called before the write: a lookup that failed after commit would fail the request with the change made,
  // and the retry finds the actor skipped, so that change would never be audited.
  const resolveActorNames = (actors: TAgentVaultGrantActor[]) =>
    resolveAgentVaultActorNames({ userDAL, groupDAL, machineIdentityService }, actors.map(grantActorRefOf));

  const writeGrants = async (
    {
      projectId,
      orgId,
      resourceType,
      resourceId,
      actors,
      expiry,
      replace,
      afterReplace
    }: {
      projectId: string;
      orgId: string;
      resourceType: TAgentVaultGrantResourceType;
      resourceId: string;
      actors: TAgentVaultGrantActor[];
      expiry?: { range: string; milliseconds: number };
      replace?: TMemberships[];
      afterReplace?: TGrantCleanup;
    },
    tx: Knex
  ) => {
    // Each actor's project membership is held until commit. A removal already in flight is waited for and the actor is
    // then refused; one that starts later waits, then deletes these grants along with the membership.
    const idsOf = (column: TAgentVaultActorColumn) =>
      actors.filter((actor) => actor.actorColumn === column).map((actor) => actor.actorId);
    const held = await membershipDAL.lockProjectMembershipsForActors(
      {
        projectId,
        userIds: idsOf("actorUserId"),
        identityIds: idsOf("actorIdentityId"),
        groupIds: idsOf("actorGroupId")
      },
      tx
    );
    const heldKeys = new Set(
      held.flatMap((row) => {
        const actor = grantActorOf(row);
        return actor ? [grantActorKey(actor)] : [];
      })
    );
    const gone = actors.find((actor) => !heldKeys.has(grantActorKey(actor)));
    if (gone) {
      throw new BadRequestError({
        message: `The ${describeGrantActor(gone)} is no longer a member of this Agent Vault project. Add them under Access Control first.`
      });
    }

    if (replace?.length) {
      await membershipDAL.delete({ $in: { id: replace.map(({ id }) => id) } }, tx);
      await afterReplace?.(replace, tx);
    }
    const memberships = await membershipDAL.insertMany(
      actors.map(({ actorColumn, actorId }) => ({
        ...agentVaultGrantScope(projectId, resourceType, resourceId),
        scopeOrgId: orgId,
        [actorColumn]: actorId,
        isActive: true
      })),
      tx
    );
    const start = new Date();
    const end = expiry && new Date(start.getTime() + expiry.milliseconds);
    if (end && Number.isNaN(end.getTime())) {
      throw new BadRequestError({ message: "Grant expiry is outside the supported date range." });
    }
    await membershipRoleDAL.insertMany(
      memberships.map((membership) => ({
        membershipId: membership.id,
        role: AgentVaultResourceRole.Consumer,
        ...(expiry && {
          isTemporary: true,
          temporaryMode: TemporaryPermissionMode.Relative,
          temporaryRange: expiry.range,
          temporaryAccessStartTime: start,
          temporaryAccessEndTime: end
        })
      })),
      tx
    );
    return memberships.map((row) => toGrantMember(row, end));
  };

  const isInProjectThroughGroup = async ({
    projectId,
    userId,
    identityId
  }: {
    projectId: string;
    userId?: string;
    identityId?: string;
  }) => {
    const groups = userId
      ? await userGroupMembershipDAL.find({ userId })
      : await identityGroupMembershipDAL.find({ identityId: identityId! });
    if (!groups.length) return false;

    const viaGroup = await membershipDAL.find({
      scope: AccessScope.Project,
      scopeProjectId: projectId,
      $in: { actorGroupId: groups.map((group) => group.groupId) }
    });
    return viaGroup.length > 0;
  };

  const assertActorInProject = async ({
    projectId,
    resourceNoun,
    userId,
    identityId,
    groupId
  }: {
    projectId: string;
    resourceNoun: string;
    userId?: string;
    identityId?: string;
    groupId?: string;
  }) => {
    const membership = await membershipDAL.findOne({
      scope: AccessScope.Project,
      scopeProjectId: projectId,
      ...(userId ? { actorUserId: userId } : {}),
      ...(identityId ? { actorIdentityId: identityId } : {}),
      ...(groupId ? { actorGroupId: groupId } : {})
    });

    if (membership) return;

    // Named, because a batch grant rejects on the first offender and the caller would otherwise have to bisect.
    let actor = describeGrantActor({ actorColumn: "actorGroupId", actorId: groupId ?? "" });
    if (userId) actor = describeGrantActor({ actorColumn: "actorUserId", actorId: userId });
    else if (identityId) actor = describeGrantActor({ actorColumn: "actorIdentityId", actorId: identityId });

    if (!groupId && (await isInProjectThroughGroup({ projectId, userId, identityId }))) {
      throw new BadRequestError({
        message: `The ${actor} is in this Agent Vault project through a group. Grant the ${resourceNoun} to the group, or add them directly under Access Control first.`
      });
    }

    throw new BadRequestError({
      message: `The ${actor} is not a member of this Agent Vault project. Add them under Access Control first.`
    });
  };

  const assertActorsInProject = async ({
    projectId,
    resourceNoun,
    actors
  }: {
    projectId: string;
    resourceNoun: string;
    actors: TAgentVaultGrantActor[];
  }) => {
    const idsByColumn = new Map<TAgentVaultActorColumn, string[]>();
    actors.forEach((actor) => {
      idsByColumn.set(actor.actorColumn, [...(idsByColumn.get(actor.actorColumn) ?? []), actor.actorId]);
    });

    const found = new Set<string>();
    await Promise.all(
      [...idsByColumn].map(async ([actorColumn, actorIds]) => {
        const rows = await membershipDAL.find({
          scope: AccessScope.Project,
          scopeProjectId: projectId,
          $in: { [actorColumn]: actorIds }
        });
        rows.forEach((row) => found.add(grantActorKey({ actorColumn, actorId: row[actorColumn]! })));
      })
    );

    // The single-actor check re-queries each offender so the caller gets the specific reason, not just a count. Every
    // one is checked, and one the re-check finds after all is still refused, so a mismatch can't let the rest through.
    const missing = actors.filter((actor) => !found.has(grantActorKey(actor)));
    for (const actor of missing) {
      // eslint-disable-next-line no-await-in-loop -- in order, so the error names the first offender the request sent
      await assertActorInProject({ projectId, resourceNoun, [ACTOR_FIELD_OF[actor.actorColumn]]: actor.actorId });
    }
    if (missing.length) {
      throw new BadRequestError({
        message: `Couldn't confirm that every user, group, and machine identity named is a member of this Agent Vault project. Send each ID once, and try again.`
      });
    }
  };

  const findGrantsByActor = async (
    { projectId, resourceType, resourceId }: TAgentVaultGrantTarget,
    actorIds: TAgentVaultGrantActorIds,
    tx: Knex
  ) => {
    const heldByKey = new Map<string, TMemberships>();
    await Promise.all(
      byActorColumn(actorIds).map(async ([actorColumn, ids]) => {
        if (!ids.length) return;
        const rows = await membershipDAL.find(
          { ...agentVaultGrantScope(projectId, resourceType, resourceId), $in: { [actorColumn]: ids } },
          { tx }
        );
        rows.forEach((row) => {
          const actorId = row[actorColumn];
          if (actorId) heldByKey.set(grantActorKey({ actorColumn, actorId }), row);
        });
      })
    );
    return heldByKey;
  };

  // Actors who already hold the resource are skipped rather than refused.
  const addGrants = async ({
    orgId,
    actorIds,
    expiry,
    afterReplace,
    ...target
  }: TAgentVaultGrantTarget & {
    orgId: string;
    actorIds: TAgentVaultGrantActorIds;
    expiry?: string;
    afterReplace?: TGrantCleanup;
  }) => {
    const { projectId, resourceType, resourceId, resourceNoun } = target;
    const supportsExpiry = resourceType !== ResourceType.AgentVaultSkill;
    const relativeMs = expiry === undefined ? undefined : ms(expiry);
    if (expiry !== undefined && (!supportsExpiry || !relativeMs || relativeMs < 1 || !Number.isFinite(relativeMs))) {
      throw new BadRequestError({ message: "Grant expiry must be a positive duration on a service or access bundle." });
    }
    if (relativeMs && Number.isNaN(new Date(Date.now() + relativeMs).getTime())) {
      throw new BadRequestError({ message: "Grant expiry is outside the supported date range." });
    }
    const actors = requestedGrantActors(actorIds);
    await assertActorsInProject({ projectId, resourceNoun, actors });
    const nameByKey = await resolveActorNames(actors);

    // The resource's row lock serializes grants on it, so reading the existing ones inside it is enough to dedupe. The
    // unique index per actor per resource stays as the backstop, and its violation has to be caught outside the
    // transaction.
    const grant = () =>
      membershipDAL.transaction(async (tx) => {
        if (!(await target.lockResource(tx))) throw new NotFoundError({ message: target.notFoundMessage });

        const heldByKey = await findGrantsByActor(target, actorIds, tx);
        const replace: TMemberships[] = [];
        if (supportsExpiry && heldByKey.size) {
          const ids = [...heldByKey.values()].map(({ id }) => id);
          const live = liveAgentVaultGrantIds(await membershipRoleDAL.findRolesByMembershipIds(ids, tx));
          for (const [key, row] of heldByKey) {
            if (row.isActive && live.has(row.id)) continue;
            replace.push(row);
            heldByKey.delete(key);
          }
        }

        const skipped = actors.filter((actor) => heldByKey.has(grantActorKey(actor))).map(grantActorRefOf);
        const toGrant = actors.filter((actor) => !heldByKey.has(grantActorKey(actor)));
        if (!toGrant.length) return { members: [], skipped };

        const created = await writeGrants(
          {
            projectId,
            orgId,
            resourceType,
            resourceId,
            actors: toGrant,
            expiry: expiry && relativeMs ? { range: expiry, milliseconds: relativeMs } : undefined,
            replace,
            afterReplace
          },
          tx
        );
        return { members: withGrantActorNames(created, nameByKey), skipped };
      });

    try {
      return await grant();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({
          message: `That user, machine identity, or group already has this ${resourceNoun}`
        });
      }
      throw err;
    }
  };

  // Actors who don't hold the resource are skipped. `afterRevoke` runs in the revoke's transaction with the rows it
  // deleted, for the cleanup losing the resource needs.
  const revokeGrants = async ({
    actorIds,
    afterRevoke,
    ...target
  }: TAgentVaultGrantTarget & {
    actorIds: TAgentVaultGrantActorIds;
    afterRevoke?: TGrantCleanup;
  }) => {
    const actors = requestedGrantActors(actorIds);
    const nameByKey = await resolveActorNames(actors);

    // The same row lock the grant path takes, so a revoke cannot race a grant or a delete of the resource.
    const outcome = await membershipDAL.transaction(async (tx) => {
      if (!(await target.lockResource(tx))) throw new NotFoundError({ message: target.notFoundMessage });

      const heldByKey = await findGrantsByActor(target, actorIds, tx);

      const skipped = actors.filter((actor) => !heldByKey.has(grantActorKey(actor))).map(grantActorRefOf);
      const held = actors.filter((actor) => heldByKey.has(grantActorKey(actor)));
      if (!held.length) return { removed: [] as TMemberships[], skipped };

      const rows = held.map((actor) => heldByKey.get(grantActorKey(actor))!);
      await membershipDAL.delete({ $in: { id: rows.map((row) => row.id) } }, tx);
      if (afterRevoke) await afterRevoke(rows, tx);
      return { removed: rows, skipped };
    });

    return { members: withGrantActorNames(outcome.removed.map(toGrantActorRef), nameByKey), skipped: outcome.skipped };
  };

  return { resolveActorNames, writeGrants, assertActorsInProject, addGrants, revokeGrants };
};

export type TAgentVaultNamedRef = { id: string; name: string };

export type TAgentVaultOtherAccess = {
  isAdmin: boolean;
  accessBundles: TAgentVaultNamedRef[];
  groups: TAgentVaultNamedRef[];
};

// How each member reaches a service or skill apart from a direct grant of their own: an admin role, held themselves or
// through a group, the access bundles that hold it and are granted to them or to a group they're in, and the groups
// they're in that hold a direct grant on it. Pass only the groups that hold a live project role, the ones a session
// counts, so this agrees with what the proxy allows.
export const otherAccessOf = <T extends TAgentVaultAccessBundleActorRef>(
  members: T[],
  {
    bundles,
    bundleGrants,
    itemGrants,
    groupIdsByMember,
    groupNameById,
    adminHolderKeys
  }: {
    // The access bundles that hold the service or skill.
    bundles: TAgentVaultNamedRef[];
    // The grants on those access bundles.
    bundleGrants: TMemberships[];
    // The direct grants on the service or skill.
    itemGrants: TMemberships[];
    // The groups with a live project role that each user and machine identity is in, by agentVaultActorKey.
    groupIdsByMember: Map<string, string[]>;
    groupNameById: Map<string, string>;
    // The agentVaultActorKey of every member and group holding a live role that reaches every service and skill.
    adminHolderKeys: Set<string>;
  }
): (T & { otherAccess: TAgentVaultOtherAccess })[] => {
  const bundleIdsByHolder = new Map<string, Set<string>>();
  bundleGrants.forEach((row) => {
    const holder = agentVaultActorKey(toGrantActorRef(row));
    bundleIdsByHolder.set(holder, (bundleIdsByHolder.get(holder) ?? new Set()).add(row.scopeResourceId ?? ""));
  });
  const groupIdsWithItem = new Set(itemGrants.flatMap((row) => (row.actorGroupId ? [row.actorGroupId] : [])));

  return members.map((member) => {
    const groupIds = groupIdsByMember.get(agentVaultActorKey(member)) ?? [];
    const holders = [
      agentVaultActorKey(member),
      ...groupIds.map((id) => agentVaultActorKey({ type: AgentVaultMemberType.Group, id }))
    ];
    return {
      ...member,
      otherAccess: {
        isAdmin: holders.some((key) => adminHolderKeys.has(key)),
        accessBundles: bundles.filter((bundle) => holders.some((key) => bundleIdsByHolder.get(key)?.has(bundle.id))),
        groups: groupIds
          .filter((id) => groupIdsWithItem.has(id))
          .map((id) => ({ id, name: groupNameById.get(id) ?? "" }))
          .sort((a, b) => a.name.localeCompare(b.name))
      }
    };
  });
};

// The actors whose grants these rows were, by kind, for the cleanup a revoke runs.
export const revokedActorIdsOf = (rows: Pick<TMemberships, "actorUserId" | "actorGroupId" | "actorIdentityId">[]) => ({
  userIds: rows.flatMap((row) => (row.actorUserId ? [row.actorUserId] : [])),
  identityIds: rows.flatMap((row) => (row.actorIdentityId ? [row.actorIdentityId] : [])),
  groupIds: rows.flatMap((row) => (row.actorGroupId ? [row.actorGroupId] : []))
});
