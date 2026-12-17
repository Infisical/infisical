import { TableName, TIdentityAccessTokenRevocations } from "@app/db/schemas";
import { ReadFrom, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { RevocationMarker } from "../models/revocation-marker";
import { TRevocationStore } from "../services/dependencies";

const PRUNE_STATEMENT_TIMEOUT_MS = 10 * 60 * 1000;

const toMarker = (row: TIdentityAccessTokenRevocations) =>
  RevocationMarker.restore({
    id: row.id,
    identityId: row.identityId,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt ?? null,
    scope: row.scope ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

export class RevocationStore implements TRevocationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(marker: RevocationMarker): Promise<void> {
    const { id, identityId, expiresAt, revokedAt, scope } = marker.toJSON();
    const db = this.connection.writer();
    try {
      await db(TableName.IdentityAccessTokenRevocation)
        .insert({ id, identityId, expiresAt, revokedAt, scope })
        .onConflict(["id"])
        .merge({ identityId, expiresAt, revokedAt, scope, updatedAt: db.fn.now() });
    } catch (error) {
      throw new DatabaseError({ error, name: "IdentityAccessTokenRevocationInsert" });
    }
  }

  async deleteByScope({ identityId, scope }: { identityId: string; scope: string }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.IdentityAccessTokenRevocation)
        .where("identityId", identityId)
        .where("scope", scope)
        .del();
    } catch (error) {
      throw new DatabaseError({ error, name: "IdentityAccessTokenRevocationDeleteByScope" });
    }
  }

  async findActiveForToken({
    tokenId,
    identityId,
    scopes
  }: {
    tokenId: string;
    identityId: string;
    scopes: string[];
  }): Promise<RevocationMarker[]> {
    const db = this.connection.reader({ readFrom: ReadFrom.Primary });
    try {
      // Equality-only UNION ALL arms, so the id arm serves from the primary key and the scope arm from the partial
      // (identityId, scope) index instead of scanning a busy identity's markers by expiresAt.
      let query = db(TableName.IdentityAccessTokenRevocation)
        .select("*")
        .where("identityId", identityId)
        .where("expiresAt", ">", db.fn.now())
        .whereIn("id", [tokenId, identityId]);

      if (scopes.length > 0) {
        query = query.unionAll([
          db(TableName.IdentityAccessTokenRevocation)
            .select("*")
            .where("identityId", identityId)
            .where("expiresAt", ">", db.fn.now())
            .whereIn("scope", scopes)
        ]);
      }

      return ((await query) as TIdentityAccessTokenRevocations[]).map(toMarker);
    } catch (error) {
      throw new DatabaseError({ error, name: "IdentityAccessTokenRevocationFindActiveForToken" });
    }
  }

  async deleteExpiredBatch(limit: number): Promise<number> {
    const db = this.connection.writer();
    try {
      await db.raw(`SET LOCAL statement_timeout = ${PRUNE_STATEMENT_TIMEOUT_MS}`);
      // The default random_page_cost of 4.0 steers the planner off the expiresAt index; SSD-backed random reads are cheap.
      await db.raw(`SET LOCAL random_page_cost = 1.1`);
      return await db(TableName.IdentityAccessTokenRevocation)
        .whereIn(
          "id",
          db(TableName.IdentityAccessTokenRevocation).where("expiresAt", "<", db.fn.now()).select("id").limit(limit)
        )
        .del();
    } catch (error) {
      throw new DatabaseError({ error, name: "IdentityAccessTokenRevocationDeleteExpired" });
    }
  }
}
