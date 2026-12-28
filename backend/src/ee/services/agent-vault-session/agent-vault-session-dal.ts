import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TAgentVaultSessions, TAgentVaultSessionsInsert } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";
import { applyMetadataFilter } from "@app/services/resource-metadata/resource-metadata-fns";

import {
  AgentVaultMemberType,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "../agent-vault/agent-vault-enums";
import { isOrphanedSession } from "./agent-vault-session-fns";
import {
  TAgentVaultSessionActor,
  TAgentVaultSessionMetadataFilter,
  TAgentVaultSessionOnBehalfOf
} from "./agent-vault-session-types";

export type TAgentVaultSessionDALFactory = ReturnType<typeof agentVaultSessionDALFactory>;

export type TAgentVaultSessionListRow = {
  id: string;
  userId: string | null;
  identityId: string | null;
  onBehalfOfUserId: string | null;
  onBehalfOfUserName: string | null;
  label: string | null;
  source: AgentVaultSessionSource;
  oauthTokenSessionId: string | null;
  oauthClientId: string | null;
  oauthClientName: string | null;
  actor: TAgentVaultSessionActor;
  onBehalfOf: TAgentVaultSessionOnBehalfOf | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  githubDelegation?: unknown;
  githubProviderExpiresAt?: Date | null;
  githubTokenRevokedAt?: Date | null;
  githubLastRevokeFailureAt?: Date | null;
  createdAt: Date;
  // Null for a session with services of its own only.
  accessBundle: { id: string | null; name: string } | null;
  // Null until the proxy uploads the session's first log chunk.
  stats: { requests: number; brokered: number | null } | null;
};

// The on-behalf-of user's own alias, since the actor's user is joined under the table's name.
const ON_BEHALF_OF_USER = "onBehalfOfUser";

// Mirrors deriveSessionStatus: a session with neither actor id, whose on-behalf-of user was deleted, or an MCP session
// whose sign-in was deleted, counts as revoked.
const orphaned = (qb: Knex.QueryBuilder) =>
  void qb
    .where((sub) => {
      void sub
        .whereNull(`${TableName.AgentVaultSession}.userId`)
        .whereNull(`${TableName.AgentVaultSession}.identityId`);
    })
    .orWhere((sub) => {
      void sub
        .whereNotNull(`${TableName.AgentVaultSession}.onBehalfOfUserName`)
        .whereNull(`${TableName.AgentVaultSession}.onBehalfOfUserId`);
    })
    .orWhere((sub) => {
      void sub
        .where(`${TableName.AgentVaultSession}.source`, AgentVaultSessionSource.App)
        .whereNull(`${TableName.AgentVaultSession}.oauthTokenSessionId`);
    });
const live = (qb: Knex.QueryBuilder) =>
  void qb
    .where((sub) => {
      void sub
        .whereNotNull(`${TableName.AgentVaultSession}.userId`)
        .orWhereNotNull(`${TableName.AgentVaultSession}.identityId`);
    })
    .where((sub) => {
      void sub
        .whereNull(`${TableName.AgentVaultSession}.onBehalfOfUserName`)
        .orWhereNotNull(`${TableName.AgentVaultSession}.onBehalfOfUserId`);
    })
    .where((sub) => {
      void sub
        .whereNot(`${TableName.AgentVaultSession}.source`, AgentVaultSessionSource.App)
        .orWhereNotNull(`${TableName.AgentVaultSession}.oauthTokenSessionId`);
    });

const statusFilter = (query: Knex.QueryBuilder, status: AgentVaultSessionStatus, now: Date) => {
  if (status === AgentVaultSessionStatus.Revoked) {
    void query.where((qb) => {
      void qb.whereNotNull(`${TableName.AgentVaultSession}.revokedAt`).orWhere(orphaned);
    });
    return;
  }
  if (status === AgentVaultSessionStatus.Expired) {
    void query
      .whereNull(`${TableName.AgentVaultSession}.revokedAt`)
      .where(live)
      .where(`${TableName.AgentVaultSession}.expiresAt`, "<=", now);
    return;
  }
  void query
    .whereNull(`${TableName.AgentVaultSession}.revokedAt`)
    .where(live)
    .where((qb) => {
      void qb
        .whereNull(`${TableName.AgentVaultSession}.expiresAt`)
        .orWhere(`${TableName.AgentVaultSession}.expiresAt`, ">", now);
    });
};

// Sessions are never deleted, so newest first alone buries one that is still in use under every session that has ended
// since. A list with no active sessions to separate, or nothing else, keeps to the (projectId, createdAt) index.
const orderForList = (
  query: Knex.QueryBuilder,
  { conn, statuses, now }: { conn: Knex; statuses?: AgentVaultSessionStatus[]; now: Date }
) => {
  const isMixed = !statuses?.length || (statuses.length > 1 && statuses.includes(AgentVaultSessionStatus.Active));
  if (isMixed) {
    const isActive = conn.select(conn.raw("1"));
    statusFilter(isActive, AgentVaultSessionStatus.Active, now);
    void query.orderByRaw("EXISTS (?) DESC", [isActive]);
  }
  return query.orderBy(`${TableName.AgentVaultSession}.createdAt`, "desc");
};

type TJoinedUser = {
  id: string | null;
  username: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
};

// A deleted user leaves only the snapshot mint took, which holds the full name in one field.
const toSessionUser = (
  user: TJoinedUser,
  snapshot: { name: string; email: string | null }
): TAgentVaultSessionOnBehalfOf => {
  if (user.id && user.username) {
    return {
      type: AgentVaultMemberType.User,
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName
    };
  }
  return {
    type: AgentVaultMemberType.User,
    id: null,
    username: snapshot.email ?? snapshot.name,
    email: snapshot.email,
    firstName: snapshot.name || null,
    lastName: null
  };
};

const toSessionActor = (row: {
  actorType?: string | null;
  userId: string | null;
  identityId: string | null;
  userUsername: string | null;
  userEmail: string | null;
  userFirstName: string | null;
  userLastName: string | null;
  identityName: string | null;
  actorName: string;
  actorEmail: string | null;
}): TAgentVaultSessionActor => {
  // Null only on rows written by a pod still on the previous release during a rolling deploy.
  const actorType =
    row.actorType ??
    (row.identityId || (!row.userId && !row.actorEmail)
      ? AgentVaultMemberType.MachineIdentity
      : AgentVaultMemberType.User);
  if (actorType === AgentVaultMemberType.MachineIdentity) {
    return { type: AgentVaultMemberType.MachineIdentity, id: row.identityId, name: row.identityName ?? row.actorName };
  }
  return toSessionUser(
    {
      id: row.userId,
      username: row.userUsername,
      email: row.userEmail,
      firstName: row.userFirstName,
      lastName: row.userLastName
    },
    { name: row.actorName, email: row.actorEmail }
  );
};

export const agentVaultSessionDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.AgentVaultSession);

  const findByTokenHash = async (tokenHash: string, tx?: Knex): Promise<TAgentVaultSessions | undefined> => {
    try {
      return await (tx || db.replicaNode())(TableName.AgentVaultSession).where({ tokenHash }).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session by token hash" });
    }
  };

  // Revoking by token and listing the proxy CA fingerprints read the primary: a script that mints and then revokes
  // or connects straight away would otherwise get a 401 from a replica that hasn't seen the new session.
  const findByTokenHashOnPrimary = async (tokenHash: string): Promise<TAgentVaultSessions | undefined> => {
    try {
      return await db(TableName.AgentVaultSession).where({ tokenHash }).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session by token hash on primary" });
    }
  };

  // An MCP session by the sign-in behind it. The replica may not have a sign-in made a moment ago, so callers that must
  // not refuse a new one read the primary (onPrimary) on a miss.
  const findByOauthTokenSessionId = async (
    oauthTokenSessionId: string,
    { onPrimary = false }: { onPrimary?: boolean } = {},
    tx?: Knex
  ): Promise<TAgentVaultSessions | undefined> => {
    try {
      return (await (tx || (onPrimary ? db : db.replicaNode()))(TableName.AgentVaultSession)
        .where({ oauthTokenSessionId, source: AgentVaultSessionSource.App })
        .first()) as TAgentVaultSessions | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session by OAuth sign-in" });
    }
  };

  const findForList = async (
    {
      projectId,
      sessionId,
      actor,
      statuses,
      sources,
      search,
      metadataFilter,
      limit,
      offset
    }: {
      projectId: string;
      sessionId?: string;
      actor?: { type: ActorType.USER | ActorType.IDENTITY; id: string };
      statuses?: AgentVaultSessionStatus[];
      sources?: AgentVaultSessionSource[];
      search?: string;
      metadataFilter?: TAgentVaultSessionMetadataFilter;
      limit: number;
      offset: number;
    },
    tx?: Knex
  ): Promise<{ sessions: TAgentVaultSessionListRow[]; totalCount: number }> => {
    try {
      const conn = tx || db.replicaNode();
      const now = new Date();

      const applyFilters = (query: Knex.QueryBuilder) => {
        void query.where(`${TableName.AgentVaultSession}.projectId`, projectId);
        if (sessionId) void query.where(`${TableName.AgentVaultSession}.id`, sessionId);
        // A session on a user's behalf is the identity's, so it is never in the user's own list.
        if (actor?.type === ActorType.USER) void query.where(`${TableName.AgentVaultSession}.userId`, actor.id);
        if (actor?.type === ActorType.IDENTITY) void query.where(`${TableName.AgentVaultSession}.identityId`, actor.id);
        if (statuses?.length) {
          void query.where((qb) => {
            statuses.forEach((status) => {
              void qb.orWhere((sub) => statusFilter(sub, status, now));
            });
          });
        }
        if (sources?.length) void query.whereIn(`${TableName.AgentVaultSession}.source`, sources);
        // Shared with the count query, so the pager describes the filtered set rather than the whole one.
        if (search) {
          const term = `%${sanitizeSqlLikeString(search)}%`;
          // Joined so the search sees the same live-then-snapshot name the rows display; searching the
          // snapshot alone would miss a renamed actor and match a name no longer shown.
          void query
            .leftJoin(TableName.Users, `${TableName.AgentVaultSession}.userId`, `${TableName.Users}.id`)
            .leftJoin(TableName.Identity, `${TableName.AgentVaultSession}.identityId`, `${TableName.Identity}.id`)
            .leftJoin(
              `${TableName.Users} as ${ON_BEHALF_OF_USER}`,
              `${TableName.AgentVaultSession}.onBehalfOfUserId`,
              `${ON_BEHALF_OF_USER}.id`
            );

          void query.where((qb) => {
            void qb
              .orWhereILike(`${TableName.AgentVaultSession}.label`, term)
              .orWhereILike(`${TableName.Identity}.name`, term)
              .orWhereILike(`${TableName.Users}.username`, term)
              // Covers a first name, a last name and the two together, so no separate checks are needed.
              .orWhereRaw(`CONCAT_WS(' ', ??, ??) ILIKE ?`, [
                `${TableName.Users}.firstName`,
                `${TableName.Users}.lastName`,
                term
              ])
              .orWhereILike(`${TableName.AgentVaultSession}.actorName`, term)
              .orWhereILike(`${TableName.AgentVaultSession}.actorEmail`, term)
              .orWhereILike(`${ON_BEHALF_OF_USER}.username`, term)
              .orWhereRaw(`CONCAT_WS(' ', ??, ??) ILIKE ?`, [
                `${ON_BEHALF_OF_USER}.firstName`,
                `${ON_BEHALF_OF_USER}.lastName`,
                term
              ])
              .orWhereILike(`${TableName.AgentVaultSession}.onBehalfOfUserName`, term)
              .orWhereILike(`${TableName.AgentVaultSession}.onBehalfOfUserEmail`, term)
              .orWhereILike(`${TableName.AgentVaultSession}.oauthClientName`, term)
              // The app's host, shown beside its self-reported name, comes from the client ID.
              .orWhereILike(`${TableName.AgentVaultSession}.oauthClientId`, term)
              .orWhereExists((sub) => {
                void sub
                  .select(db.raw("1"))
                  .from(TableName.AgentVaultSessionAccessBundle)
                  .leftJoin(
                    TableName.AgentVaultAccessBundle,
                    `${TableName.AgentVaultAccessBundle}.id`,
                    `${TableName.AgentVaultSessionAccessBundle}.accessBundleId`
                  )
                  .whereRaw(`?? = ??`, [
                    `${TableName.AgentVaultSessionAccessBundle}.sessionId`,
                    `${TableName.AgentVaultSession}.id`
                  ])
                  // The live name is what the row displays, with the snapshot standing in once the
                  // bundle is gone, so the search has to look at whichever one is shown.
                  .whereRaw(`COALESCE(??, ??) ILIKE ?`, [
                    `${TableName.AgentVaultAccessBundle}.name`,
                    `${TableName.AgentVaultSessionAccessBundle}.accessBundleName`,
                    term
                  ]);
              });
          });
        }
        if (metadataFilter?.length) {
          void applyMetadataFilter(query, metadataFilter, "agentVaultSessionId", TableName.AgentVaultSession);
        }
        return query;
      };

      const countResult = (await applyFilters(conn(TableName.AgentVaultSession))
        .count(`${TableName.AgentVaultSession}.id as count`)
        .first()) as { count: string } | undefined;
      const totalCount = parseInt(countResult?.count || "0", 10);

      const pageIds = (await orderForList(applyFilters(conn(TableName.AgentVaultSession)), { conn, statuses, now })
        .limit(limit)
        .offset(offset)
        .select(`${TableName.AgentVaultSession}.id`)) as { id: string }[];

      if (!pageIds.length) return { sessions: [], totalCount };

      const pagePosition = new Map(pageIds.map(({ id }, position) => [id, position]));
      const rows = (await conn(TableName.AgentVaultSession)
        .whereIn(`${TableName.AgentVaultSession}.id`, [...pagePosition.keys()])
        .leftJoin(TableName.Users, `${TableName.AgentVaultSession}.userId`, `${TableName.Users}.id`)
        .leftJoin(TableName.Identity, `${TableName.AgentVaultSession}.identityId`, `${TableName.Identity}.id`)
        .leftJoin(
          `${TableName.Users} as ${ON_BEHALF_OF_USER}`,
          `${TableName.AgentVaultSession}.onBehalfOfUserId`,
          `${ON_BEHALF_OF_USER}.id`
        )
        .leftJoin(
          TableName.AgentVaultSessionAccessBundle,
          `${TableName.AgentVaultSessionAccessBundle}.sessionId`,
          `${TableName.AgentVaultSession}.id`
        )
        // The snapshot on the junction row is what a deleted bundle leaves behind; while the bundle is
        // still there its current name is the truthful one, so a rename shows on every session at once.
        .leftJoin(
          TableName.AgentVaultAccessBundle,
          `${TableName.AgentVaultAccessBundle}.id`,
          `${TableName.AgentVaultSessionAccessBundle}.accessBundleId`
        )
        .leftJoin(
          TableName.AgentVaultSessionStats,
          `${TableName.AgentVaultSessionStats}.sessionId`,
          `${TableName.AgentVaultSession}.id`
        )
        .leftJoin(
          TableName.AgentVaultGitHubLease,
          `${TableName.AgentVaultGitHubLease}.sessionId`,
          `${TableName.AgentVaultSession}.id`
        )
        .select(
          db.ref("id").withSchema(TableName.AgentVaultSession),
          db.ref("userId").withSchema(TableName.AgentVaultSession),
          db.ref("identityId").withSchema(TableName.AgentVaultSession),
          db.ref("label").withSchema(TableName.AgentVaultSession),
          db.ref("source").withSchema(TableName.AgentVaultSession),
          db.ref("oauthTokenSessionId").withSchema(TableName.AgentVaultSession),
          db.ref("oauthClientId").withSchema(TableName.AgentVaultSession),
          db.ref("oauthClientName").withSchema(TableName.AgentVaultSession),
          db.ref("expiresAt").withSchema(TableName.AgentVaultSession),
          db.ref("revokedAt").withSchema(TableName.AgentVaultSession),
          db.ref("githubDelegation").withSchema(TableName.AgentVaultSession),
          db.ref("providerExpiresAt").withSchema(TableName.AgentVaultGitHubLease).as("githubProviderExpiresAt"),
          db.ref("revokedAt").withSchema(TableName.AgentVaultGitHubLease).as("githubTokenRevokedAt"),
          db.ref("lastRevokeFailureAt").withSchema(TableName.AgentVaultGitHubLease).as("githubLastRevokeFailureAt"),
          db.ref("createdAt").withSchema(TableName.AgentVaultSession),
          db.ref("actorType").withSchema(TableName.AgentVaultSession),
          db.ref("username").withSchema(TableName.Users).as("userUsername"),
          db.ref("email").withSchema(TableName.Users).as("userEmail"),
          db.ref("firstName").withSchema(TableName.Users).as("userFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("userLastName"),
          db.ref("name").withSchema(TableName.Identity).as("identityName"),
          db.ref("actorName").withSchema(TableName.AgentVaultSession),
          db.ref("actorEmail").withSchema(TableName.AgentVaultSession),
          db.ref("onBehalfOfUserId").withSchema(TableName.AgentVaultSession),
          db.ref("onBehalfOfUserName").withSchema(TableName.AgentVaultSession),
          db.ref("onBehalfOfUserEmail").withSchema(TableName.AgentVaultSession),
          db.ref("username").withSchema(ON_BEHALF_OF_USER).as("onBehalfOfUserLiveUsername"),
          db.ref("email").withSchema(ON_BEHALF_OF_USER).as("onBehalfOfUserLiveEmail"),
          db.ref("firstName").withSchema(ON_BEHALF_OF_USER).as("onBehalfOfUserLiveFirstName"),
          db.ref("lastName").withSchema(ON_BEHALF_OF_USER).as("onBehalfOfUserLiveLastName"),
          db.ref("accessBundleId").withSchema(TableName.AgentVaultSessionAccessBundle),
          db.ref("accessBundleName").withSchema(TableName.AgentVaultSessionAccessBundle),
          db.ref("name").withSchema(TableName.AgentVaultAccessBundle).as("liveAccessBundleName"),
          db.ref("requests").withSchema(TableName.AgentVaultSessionStats).as("statsRequests"),
          db.ref("brokered").withSchema(TableName.AgentVaultSessionStats).as("statsBrokered")
        )) as {
        id: string;
        userId: string | null;
        identityId: string | null;
        label: string | null;
        source: string;
        oauthTokenSessionId: string | null;
        oauthClientId: string | null;
        oauthClientName: string | null;
        expiresAt: Date | null;
        revokedAt: Date | null;
        githubDelegation: unknown;
        githubProviderExpiresAt: Date | null;
        githubTokenRevokedAt: Date | null;
        githubLastRevokeFailureAt: Date | null;
        createdAt: Date;
        actorType: string | null;
        userUsername: string | null;
        userEmail: string | null;
        userFirstName: string | null;
        userLastName: string | null;
        identityName: string | null;
        actorName: string;
        actorEmail: string | null;
        onBehalfOfUserId: string | null;
        onBehalfOfUserName: string | null;
        onBehalfOfUserEmail: string | null;
        onBehalfOfUserLiveUsername: string | null;
        onBehalfOfUserLiveEmail: string | null;
        onBehalfOfUserLiveFirstName: string | null;
        onBehalfOfUserLiveLastName: string | null;
        accessBundleId: string | null;
        accessBundleName: string | null;
        liveAccessBundleName: string | null;
        // bigint columns, which pg returns as strings
        statsRequests: string | null;
        statsBrokered: string | null;
      }[];

      const sessions: TAgentVaultSessionListRow[] = rows.map((row) => {
        return {
          id: row.id,
          userId: row.userId,
          identityId: row.identityId,
          onBehalfOfUserId: row.onBehalfOfUserId,
          onBehalfOfUserName: row.onBehalfOfUserName,
          label: row.label,
          source: row.source as AgentVaultSessionSource,
          oauthTokenSessionId: row.oauthTokenSessionId,
          oauthClientId: row.oauthClientId,
          oauthClientName: row.oauthClientName,
          actor: toSessionActor(row),
          onBehalfOf:
            row.onBehalfOfUserName !== null
              ? toSessionUser(
                  {
                    id: row.onBehalfOfUserId,
                    username: row.onBehalfOfUserLiveUsername,
                    email: row.onBehalfOfUserLiveEmail,
                    firstName: row.onBehalfOfUserLiveFirstName,
                    lastName: row.onBehalfOfUserLiveLastName
                  },
                  { name: row.onBehalfOfUserName, email: row.onBehalfOfUserEmail }
                )
              : null,
          expiresAt: row.expiresAt,
          revokedAt: row.revokedAt,
          ...(row.githubDelegation
            ? {
                githubDelegation: row.githubDelegation,
                githubProviderExpiresAt: row.githubProviderExpiresAt,
                githubTokenRevokedAt: row.githubTokenRevokedAt,
                githubLastRevokeFailureAt: row.githubLastRevokeFailureAt
              }
            : {}),
          createdAt: row.createdAt,
          accessBundle:
            row.accessBundleName === null
              ? null
              : { id: row.accessBundleId, name: row.liveAccessBundleName ?? row.accessBundleName },
          stats:
            row.statsRequests === null
              ? null
              : {
                  requests: Number(row.statsRequests),
                  brokered: row.statsBrokered === null ? null : Number(row.statsBrokered)
                }
        };
      });

      sessions.sort((a, b) => (pagePosition.get(a.id) ?? 0) - (pagePosition.get(b.id) ?? 0));
      return { sessions, totalCount };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault sessions" });
    }
  };

  // Conditional so two concurrent revokes cannot both believe they were the one that revoked it. The loser
  // gets no row back, which is what keeps the audit trail down to a single revocation. A session whose owner, or the
  // user it was started on behalf of, was deleted is skipped too: updatedAt is the only record of when, and this write
  // would move it. So is an MCP session whose sign-in is gone.
  const revokeIfActive = async (id: string, revokedAt: Date, tx?: Knex) => {
    try {
      const [row] = (await (tx || db)(TableName.AgentVaultSession)
        .where({ id })
        .whereNull("revokedAt")
        .where((qb) => {
          void qb.whereNotNull("userId").orWhereNotNull("identityId");
        })
        .where((qb) => {
          void qb.whereNull("onBehalfOfUserName").orWhereNotNull("onBehalfOfUserId");
        })
        .where((qb) => {
          void qb.whereNot("source", AgentVaultSessionSource.App).orWhereNotNull("oauthTokenSessionId");
        })
        .update({ revokedAt }, "*")) as TAgentVaultSessions[];
      return row as TAgentVaultSessions | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Revoke agent vault session" });
    }
  };

  // Only the rows: resolve refuses a revoked session, and the next refresh of its sign-in is refused, which deletes the
  // sign-in then. Deleting each sign-in here would hold this transaction open for a call per session. Sessions that
  // already ended are left as they are, like revokeIfActive.
  const revokeActiveByMcpGatewayId = async (mcpGatewayId: string, revokedAt: Date, tx: Knex) => {
    try {
      const rows = (await tx(TableName.AgentVaultSession)
        .where({ mcpGatewayId, source: AgentVaultSessionSource.App })
        .whereNull("revokedAt")
        .whereNotNull("userId")
        .whereNotNull("oauthTokenSessionId")
        .update({ revokedAt }, ["id"])) as { id: string }[];
      return rows.length;
    } catch (error) {
      throw new DatabaseError({ error, name: "Revoke MCP gateway's agent vault sessions" });
    }
  };

  // The apps with a live MCP session in the project, one row per client ID however many members connected it.
  const findActiveAppClientIds = async (projectId: string, tx: Knex) => {
    try {
      const rows = (await tx(TableName.AgentVaultSession)
        .where({ projectId, source: AgentVaultSessionSource.App })
        .whereNull("revokedAt")
        .whereNotNull("userId")
        .whereNotNull("oauthTokenSessionId")
        .whereNotNull("oauthClientId")
        .distinct("oauthClientId")) as { oauthClientId: string }[];
      return rows.map((row) => row.oauthClientId);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find connected apps in agent vault project" });
    }
  };

  // Same guards and same reasoning as revokeActiveByMcpGatewayId: only the rows, and only sessions still live. Returns
  // the revoked sessions' ids, which the managed MCP gateway is told about once the transaction commits.
  const revokeActiveByOauthClientIds = async (
    { projectId, oauthClientIds }: { projectId: string; oauthClientIds: string[] },
    revokedAt: Date,
    tx: Knex
  ): Promise<string[]> => {
    if (!oauthClientIds.length) return [];
    try {
      const rows = (await tx(TableName.AgentVaultSession)
        .where({ projectId, source: AgentVaultSessionSource.App })
        .whereIn("oauthClientId", oauthClientIds)
        .whereNull("revokedAt")
        .whereNotNull("userId")
        .whereNotNull("oauthTokenSessionId")
        .update({ revokedAt }, ["id"])) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Revoke apps' agent vault sessions" });
    }
  };

  // One statement on the primary: the row is locked, then rewritten only if it still has an owner (and, on a
  // user's behalf, its user; for an MCP session, its sign-in), and its label
  // before the write comes back. So two quick edits can't both read a stale label, the caller audits what
  // actually changed, and a session whose owner was just deleted isn't written even if a replica hasn't seen
  // that yet: updatedAt is the only record of when the owner went. No row back means no such session.
  const updateLabel = async (id: string, projectId: string, label: string | null, tx?: Knex) => {
    try {
      const { rows } = (await (tx || db).raw(
        `WITH previous AS (
          SELECT id, label, "userId", "identityId", "onBehalfOfUserId", "onBehalfOfUserName", "source",
            "oauthTokenSessionId"
          FROM ?? WHERE id = ? AND "projectId" = ? FOR UPDATE
        ), updated AS (
          UPDATE ?? AS session SET label = ? FROM previous
          WHERE session.id = previous.id AND (previous."userId" IS NOT NULL OR previous."identityId" IS NOT NULL)
            AND (previous."onBehalfOfUserName" IS NULL OR previous."onBehalfOfUserId" IS NOT NULL)
            AND (previous."source" <> ? OR previous."oauthTokenSessionId" IS NOT NULL)
          RETURNING session.id
        )
        SELECT previous.label AS "previousLabel", EXISTS (SELECT 1 FROM updated) AS "isUpdated" FROM previous`,
        [TableName.AgentVaultSession, id, projectId, TableName.AgentVaultSession, label, AgentVaultSessionSource.App]
      )) as { rows: { previousLabel: string | null; isUpdated: boolean }[] };
      return rows[0] as { previousLabel: string | null; isUpdated: boolean } | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update agent vault session label" });
    }
  };

  // For an edit that leaves the label alone: locks the row on the primary and tells whether it may be written, under
  // the same rule and for the same reason as updateLabel. No row back means no such session.
  const lockForEdit = async (id: string, projectId: string, tx?: Knex) => {
    try {
      const row = (await (tx || db)(TableName.AgentVaultSession)
        .where({ id, projectId })
        .forUpdate()
        .first(
          "label",
          "userId",
          "identityId",
          "onBehalfOfUserId",
          "onBehalfOfUserName",
          "source",
          "oauthTokenSessionId"
        )) as
        | Pick<
            TAgentVaultSessions,
            | "label"
            | "userId"
            | "identityId"
            | "onBehalfOfUserId"
            | "onBehalfOfUserName"
            | "source"
            | "oauthTokenSessionId"
          >
        | undefined;
      if (!row) return undefined;
      return { previousLabel: row.label ?? null, isEditable: !isOrphanedSession(row) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault session for edit" });
    }
  };

  // Read after a write that didn't happen, so the answer reflects the row as it is, not as a replica last saw it.
  const findByIdOnPrimary = async (id: string, projectId: string, tx?: Knex) => {
    try {
      return (await (tx || db)(TableName.AgentVaultSession).where({ id, projectId }).first()) as
        | TAgentVaultSessions
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session" });
    }
  };

  // The id is chosen by the caller because the session log key is wrapped with it before the row exists.
  const createWithId = async (data: TAgentVaultSessionsInsert & { id: string }, tx?: Knex) => {
    try {
      const [session] = await (tx || db)(TableName.AgentVaultSession)
        .insert(data as never)
        .returning("*");
      return session;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create Agent Vault session" });
    }
  };

  return {
    ...orm,
    findByTokenHash,
    findByTokenHashOnPrimary,
    findByOauthTokenSessionId,
    findForList,
    revokeIfActive,
    revokeActiveByMcpGatewayId,
    findActiveAppClientIds,
    revokeActiveByOauthClientIds,
    updateLabel,
    lockForEdit,
    findByIdOnPrimary,
    createWithId
  };
};
