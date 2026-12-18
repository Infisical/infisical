import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TDynamicSecretOauthConnections, TDynamicSecretOauthConnectionsUpdate } from "@app/db/schemas";
import { DynamicSecretStatus } from "@app/ee/services/dynamic-secret/dynamic-secret-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify, TOrmify } from "@app/lib/knex";

import {
  DynamicSecretOAuthConnectionStatus,
  TDynamicSecretOAuthConnectionOwner
} from "./dynamic-secret-oauth-connection-types";

export type TDynamicSecretOAuthConnectionListItem = TDynamicSecretOauthConnections & {
  ownerName: string;
  activeLeaseCount: number;
};

export interface TDynamicSecretOAuthConnectionDALFactory extends TOrmify<TableName.DynamicSecretOAuthConnection> {
  findByOwner: (
    dynamicSecretId: string,
    owner: TDynamicSecretOAuthConnectionOwner,
    tx?: Knex
  ) => Promise<TDynamicSecretOauthConnections | undefined>;
  upsertForOwner: (
    data: Pick<
      TDynamicSecretOauthConnections,
      "dynamicSecretId" | "encryptedCredentials" | "accessTokenExpiresAt" | "grantedScope"
    > & { owner: TDynamicSecretOAuthConnectionOwner },
    tx?: Knex
  ) => Promise<TDynamicSecretOauthConnections>;
  updateIfVersion: (
    id: string,
    expectedVersion: number,
    data: Omit<TDynamicSecretOauthConnectionsUpdate, "version">,
    tx?: Knex
  ) => Promise<TDynamicSecretOauthConnections | undefined>;
  listWithOwners: (
    dynamicSecretId: string,
    filter: { search?: string; offset: number; limit: number; owner?: TDynamicSecretOAuthConnectionOwner },
    tx?: Knex
  ) => Promise<{ connections: TDynamicSecretOAuthConnectionListItem[]; totalCount: number }>;
  findAllForDynamicSecret: (
    dynamicSecretId: string,
    tx?: Knex
  ) => Promise<Pick<TDynamicSecretOauthConnections, "id" | "encryptedCredentials">[]>;
  deleteLeasesForConnection: (
    filter: { dynamicSecretId: string; connectionId: string },
    tx?: Knex
  ) => Promise<string[]>;
  isDynamicSecretDeletingForShare: (dynamicSecretId: string, tx: Knex) => Promise<boolean>;
}

const ownerColumns = (owner: TDynamicSecretOAuthConnectionOwner) =>
  owner.type === ActorType.USER ? { userId: owner.id, identityId: null } : { userId: null, identityId: owner.id };

export const dynamicSecretOAuthConnectionDALFactory = (db: TDbClient): TDynamicSecretOAuthConnectionDALFactory => {
  const orm = ormify(db, TableName.DynamicSecretOAuthConnection);

  // Reads the primary: a replica can lag behind a refresh, and a refresh token read from it may already have been
  // rotated away by the authorization server.
  const findByOwner: TDynamicSecretOAuthConnectionDALFactory["findByOwner"] = async (dynamicSecretId, owner, tx) => {
    try {
      return await (tx || db)(TableName.DynamicSecretOAuthConnection)
        .where({
          dynamicSecretId,
          ...(owner.type === ActorType.USER ? { userId: owner.id } : { identityId: owner.id })
        })
        .first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find dynamic secret OAuth connection by owner" });
    }
  };

  // A reconnect keeps the row's id, so leases that point at it through config.connectionId keep pointing at it.
  const upsertForOwner: TDynamicSecretOAuthConnectionDALFactory["upsertForOwner"] = async ({ owner, ...data }, tx) => {
    try {
      const [connection] = await (tx || db)(TableName.DynamicSecretOAuthConnection)
        .insert({
          ...data,
          ...ownerColumns(owner),
          status: DynamicSecretOAuthConnectionStatus.Active,
          version: 1
        })
        .onConflict(["dynamicSecretId", owner.type === ActorType.USER ? "userId" : "identityId"])
        .merge({
          encryptedCredentials: data.encryptedCredentials,
          accessTokenExpiresAt: data.accessTokenExpiresAt,
          grantedScope: data.grantedScope,
          status: DynamicSecretOAuthConnectionStatus.Active,
          statusDetails: null,
          lastRefreshedAt: null,
          version: db.raw(`"${TableName.DynamicSecretOAuthConnection}"."version" + 1`)
        })
        .returning("*");
      return connection;
    } catch (error) {
      throw new DatabaseError({ error, name: "Upsert dynamic secret OAuth connection" });
    }
  };

  // Compare-and-set on version, so a refresh that finishes after the user reconnected can't overwrite the new tokens.
  const updateIfVersion: TDynamicSecretOAuthConnectionDALFactory["updateIfVersion"] = async (
    id,
    expectedVersion,
    data,
    tx
  ) => {
    const [connection] = await orm.update({ id, version: expectedVersion }, { ...data, $incr: { version: 1 } }, tx);
    return connection;
  };

  const listWithOwners: TDynamicSecretOAuthConnectionDALFactory["listWithOwners"] = async (
    dynamicSecretId,
    { search, offset, limit, owner },
    tx
  ) => {
    try {
      const conn = tx || db.replicaNode();
      const ownerNameSql = `COALESCE("${TableName.Users}"."username", "${TableName.Identity}"."name")`;

      const query = conn(TableName.DynamicSecretOAuthConnection)
        .leftJoin(TableName.Users, `${TableName.DynamicSecretOAuthConnection}.userId`, `${TableName.Users}.id`)
        .leftJoin(
          TableName.Identity,
          `${TableName.DynamicSecretOAuthConnection}.identityId`,
          `${TableName.Identity}.id`
        )
        .where(`${TableName.DynamicSecretOAuthConnection}.dynamicSecretId`, dynamicSecretId);

      if (owner) {
        const ownerColumn = owner.type === ActorType.USER ? "userId" : "identityId";
        void query.where(`${TableName.DynamicSecretOAuthConnection}.${ownerColumn}`, owner.id);
      }

      if (search) {
        const term = `%${sanitizeSqlLikeString(search)}%`;
        void query.where((qb) => {
          void qb
            .whereILike(`${TableName.Users}.username`, term)
            .orWhereILike(`${TableName.Users}.email`, term)
            .orWhereILike(`${TableName.Identity}.name`, term);
        });
      }

      const [selectedRows, countResult] = await Promise.all([
        query
          .clone()
          .select(db.raw(`"${TableName.DynamicSecretOAuthConnection}".*`))
          .select(db.raw(`${ownerNameSql} as "ownerName"`))
          .orderByRaw(`${ownerNameSql} ASC`)
          .orderBy(`${TableName.DynamicSecretOAuthConnection}.id`, "asc")
          .offset(offset)
          .limit(limit),
        query.clone().count(`${TableName.DynamicSecretOAuthConnection}.id as count`).first()
      ]);

      const rows = selectedRows as unknown as (TDynamicSecretOauthConnections & { ownerName: string | null })[];
      const connectionIds = rows.map(({ id }) => id);
      const leaseCounts = connectionIds.length
        ? ((await conn(TableName.DynamicSecretLease)
            .where({ dynamicSecretId })
            .whereRaw(`config->>'connectionId' = ANY(?)`, [connectionIds])
            .select(db.raw(`config->>'connectionId' as "connectionId"`))
            .count("* as count")
            .groupByRaw(`config->>'connectionId'`)) as { connectionId: string; count: string | number }[])
        : [];
      const leaseCountByConnection = new Map(
        leaseCounts.map(({ connectionId, count }) => [connectionId, Number(count)])
      );

      return {
        connections: rows.map((row) => ({
          ...row,
          ownerName: row.ownerName ?? "",
          activeLeaseCount: leaseCountByConnection.get(row.id) ?? 0
        })),
        totalCount: Number((countResult as { count?: string | number } | undefined)?.count ?? 0)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "List dynamic secret OAuth connections" });
    }
  };

  const findAllForDynamicSecret: TDynamicSecretOAuthConnectionDALFactory["findAllForDynamicSecret"] = async (
    dynamicSecretId,
    tx
  ) => {
    try {
      return await (tx || db)(TableName.DynamicSecretOAuthConnection)
        .where({ dynamicSecretId })
        .select("id", "encryptedCredentials");
    } catch (error) {
      throw new DatabaseError({ error, name: "Find all OAuth connections of a dynamic secret" });
    }
  };

  // Leases of a user's connection create nothing at the provider, so deleting their rows ends them.
  const deleteLeasesForConnection: TDynamicSecretOAuthConnectionDALFactory["deleteLeasesForConnection"] = async (
    { dynamicSecretId, connectionId },
    tx
  ) => {
    try {
      const deleted = (await (tx || db)(TableName.DynamicSecretLease)
        .where({ dynamicSecretId })
        .whereRaw(`config->>'connectionId' = ?`, [connectionId])
        .delete()
        .returning("id")) as { id: string }[];
      return deleted.map(({ id }) => id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete leases of dynamic secret OAuth connection" });
    }
  };

  // The share lock makes a delete that marks the dynamic secret Deleting wait for the caller's transaction, and every
  // transaction after the mark see it, so the delete's revoke reads each user's latest tokens.
  const isDynamicSecretDeletingForShare: TDynamicSecretOAuthConnectionDALFactory["isDynamicSecretDeletingForShare"] =
    async (dynamicSecretId, tx) => {
      try {
        const dynamicSecret = await tx(TableName.DynamicSecret)
          .where({ id: dynamicSecretId })
          .forShare()
          .first("status");
        return !dynamicSecret || dynamicSecret.status === DynamicSecretStatus.Deleting;
      } catch (error) {
        throw new DatabaseError({ error, name: "Check whether a dynamic secret is being deleted" });
      }
    };

  return {
    ...orm,
    findByOwner,
    findAllForDynamicSecret,
    deleteLeasesForConnection,
    isDynamicSecretDeletingForShare,
    upsertForOwner,
    updateIfVersion,
    listWithOwners
  };
};
