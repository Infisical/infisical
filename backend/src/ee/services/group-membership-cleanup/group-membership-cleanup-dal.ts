import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, ProjectVersion, TableName } from "@app/db/schemas";
import { LIVE_PAM_SESSION_STATUSES } from "@app/ee/services/pam-session/pam-session-fns";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

type TMemberKind = ActorType.USER | ActorType.IDENTITY;

const MEMBER_COLUMNS: Readonly<
  Record<
    TMemberKind,
    {
      membership: "actorUserId" | "actorIdentityId";
      groupTable: TableName.UserGroupMembership | TableName.IdentityGroupMembership;
      groupColumn: "userId" | "identityId";
    }
  >
> = {
  [ActorType.USER]: { membership: "actorUserId", groupTable: TableName.UserGroupMembership, groupColumn: "userId" },
  [ActorType.IDENTITY]: {
    membership: "actorIdentityId",
    groupTable: TableName.IdentityGroupMembership,
    groupColumn: "identityId"
  }
};

export type TOrphanedGroupExitActor = { orgId: string; actorUserId: string | null; actorIdentityId: string | null };

export type TGroupMembershipCleanupDALFactory = ReturnType<typeof groupMembershipCleanupDALFactory>;

// Reads and deletes for the legacy group exit and join consumers that no product domain owns yet (legacy E2EE keys),
// and the sweeper's orphan finders.
export const groupMembershipCleanupDALFactory = (db: TDbClient) => {
  // Whether the row's actor holds a membership in the row's project, its own or through a group it is in, pending group
  // members included (GrantStore ignores isPending). anyScope also counts resource memberships under the project, for
  // rows (PAM sessions, Agent Vault values) that a resource grant alone can keep.
  const $reachesProject =
    (
      conn: Knex,
      {
        kind,
        projectIdRef,
        actorIdRef,
        anyScope
      }: {
        kind: TMemberKind;
        projectIdRef: string;
        actorIdRef: string;
        anyScope: boolean;
      }
    ) =>
    (qb: Knex.QueryBuilder) => {
      const { membership, groupTable, groupColumn } = MEMBER_COLUMNS[kind];
      void qb
        .select(conn.raw("1"))
        .from({ reach: TableName.Membership })
        .whereRaw("?? = ??", ["reach.scopeProjectId", projectIdRef])
        .modify((scoped) => {
          if (!anyScope) void scoped.where("reach.scope", AccessScope.Project);
        })
        .where((holder) => {
          void holder.whereRaw("?? = ??", [`reach.${membership}`, actorIdRef]).orWhereExists((viaGroup) => {
            void viaGroup
              .select(conn.raw("1"))
              .from({ member: groupTable })
              .whereRaw("?? = ??", ["member.groupId", "reach.actorGroupId"])
              .whereRaw("?? = ??", [`member.${groupColumn}`, actorIdRef]);
          });
        });
    };

  const deleteUnreachableProjectKeys = async ({ orgId, userIds }: { orgId: string; userIds: string[] }, tx: Knex) => {
    if (!userIds.length) return 0;
    try {
      return await tx(TableName.ProjectKeys)
        .whereIn(`${TableName.ProjectKeys}.receiverId`, userIds)
        .whereIn(`${TableName.ProjectKeys}.projectId`, tx(TableName.Project).where({ orgId }).select("id"))
        .whereNotExists(
          $reachesProject(tx, {
            kind: ActorType.USER,
            projectIdRef: `${TableName.ProjectKeys}.projectId`,
            actorIdRef: `${TableName.ProjectKeys}.receiverId`,
            anyScope: false
          })
        )
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete unreachable legacy project keys" });
    }
  };

  // Legacy E2EE projects of the org that each user reaches through a group and holds no key for.
  const findGroupProjectsMissingKeys = async ({ orgId, userIds }: { orgId: string; userIds: string[] }, tx: Knex) => {
    if (!userIds.length) return [];
    try {
      return (await tx({ ugm: TableName.UserGroupMembership })
        .join({ gm: TableName.Membership }, "gm.actorGroupId", "ugm.groupId")
        .join({ p: TableName.Project }, "p.id", "gm.scopeProjectId")
        .where("gm.scope", AccessScope.Project)
        .where("p.orgId", orgId)
        .whereIn("p.version", [ProjectVersion.V1, ProjectVersion.V2])
        .whereIn("ugm.userId", userIds)
        .whereNotExists((key) => {
          void key
            .select(tx.raw("1"))
            .from({ pk: TableName.ProjectKeys })
            .whereRaw("?? = ??", ["pk.projectId", "p.id"])
            .whereRaw("?? = ??", ["pk.receiverId", "ugm.userId"]);
        })
        .distinct("ugm.userId as userId", "p.id as projectId")) as { userId: string; projectId: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group projects missing legacy keys" });
    }
  };

  const $orphansOf = async (
    conn: Knex,
    limit: number,
    source: (kind: TMemberKind) => {
      query: Knex.QueryBuilder;
      projectIdRef: string;
      actorIdRef: string;
      anyScope: boolean;
    }
  ): Promise<TOrphanedGroupExitActor[]> => {
    const orphans: TOrphanedGroupExitActor[] = [];
    for (const kind of [ActorType.USER, ActorType.IDENTITY] as const) {
      const { query, projectIdRef, actorIdRef, anyScope } = source(kind);
      // eslint-disable-next-line no-await-in-loop
      const rows = (await query
        .join({ p: TableName.Project }, "p.id", projectIdRef)
        .whereNotNull(actorIdRef)
        .whereNotExists($reachesProject(conn, { kind, projectIdRef, actorIdRef, anyScope }))
        .distinct("p.orgId as orgId", `${actorIdRef} as actorId`)
        .limit(limit)) as { orgId: string; actorId: string }[];
      orphans.push(
        ...rows.map(({ orgId, actorId }) => ({
          orgId,
          actorUserId: kind === ActorType.USER ? actorId : null,
          actorIdentityId: kind === ActorType.IDENTITY ? actorId : null
        }))
      );
    }
    return orphans;
  };

  // Actors holding privileges, live PAM sessions or Agent Vault values in a project they no longer reach, per org. Runs
  // on the replica under a statement timeout: it scans whole tables and the consumer re-checks on the primary anyway.
  const findOrphanedGroupExitActors = async ({
    limit,
    statementTimeoutMs
  }: {
    limit: number;
    statementTimeoutMs: number;
  }) => {
    try {
      return await db.replicaNode().transaction(async (trx) => {
        await trx.raw(`SET LOCAL statement_timeout = ${Math.floor(statementTimeoutMs)}`);
        const privileges = await $orphansOf(trx, limit, (kind) => ({
          query: trx({ ap: TableName.AdditionalPrivilege }),
          projectIdRef: "ap.projectId",
          actorIdRef: `ap.${MEMBER_COLUMNS[kind].membership}`,
          anyScope: false
        }));
        const pamSessions = await $orphansOf(trx, limit, (kind) => ({
          query: trx({ s: TableName.PamSession })
            .whereIn("s.status", LIVE_PAM_SESSION_STATUSES)
            // The consumer never terminates a session whose account was deleted, so it would be re-sent every night.
            .whereNotNull("s.accountId"),
          projectIdRef: "s.projectId",
          actorIdRef: `s.${MEMBER_COLUMNS[kind].groupColumn}`,
          anyScope: true
        }));
        const agentVaultValues = await $orphansOf(trx, limit, (kind) => ({
          query: trx({ v: TableName.AgentVaultPersonalValue }).join(
            { svc: TableName.AgentVaultService },
            "svc.id",
            "v.serviceId"
          ),
          projectIdRef: "svc.projectId",
          actorIdRef: `v.${MEMBER_COLUMNS[kind].groupColumn}`,
          anyScope: true
        }));
        return [...privileges, ...pamSessions, ...agentVaultValues];
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find orphaned group exit actors" });
    }
  };

  return { deleteUnreachableProjectKeys, findGroupProjectsMissingKeys, findOrphanedGroupExitActors };
};
