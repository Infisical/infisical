import { Knex } from "knex";

import { TableName, TRelays } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection, toCount } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { Relay } from "../models/relay";
import { TRelayListFilter, TRelayStore } from "../services/dependencies";

const pgCode = (error: unknown) => (error as { code?: string } | undefined)?.code;

const toRelay = (row: TRelays | undefined) => (row ? Relay.restore(row) : null);

// orgId null selects instance relays.
const scopeToOrg = (query: Knex.QueryBuilder, orgId: string | null) =>
  orgId === null ? query.whereNull(`${TableName.Relay}.orgId`) : query.where(`${TableName.Relay}.orgId`, orgId);

export class RelayStore implements TRelayStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Relay | null> {
    if (!isUuidV4(id)) return null;
    try {
      return toRelay(await this.connection.reader(options)(TableName.Relay).where({ id }).first());
    } catch (error) {
      throw new DatabaseError({ error, name: "FindRelayById" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<Relay | null> {
    if (!isUuidV4(id) || !isUuidV4(orgId)) return null;
    try {
      return toRelay(await this.connection.reader(options)(TableName.Relay).where({ id, orgId }).first());
    } catch (error) {
      throw new DatabaseError({ error, name: "FindRelayInOrg" });
    }
  }

  async findByName(
    { name, orgId }: { name: string; orgId: string | null },
    options?: TReadOptions
  ): Promise<Relay | null> {
    if (orgId !== null && !isUuidV4(orgId)) return null;
    try {
      const query = this.connection.reader(options)(TableName.Relay).where({ name });
      return toRelay((await scopeToOrg(query, orgId).first()) as TRelays | undefined);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindRelayByName" });
    }
  }

  async findByIdentity(
    { identityId, orgId }: { identityId: string; orgId: string },
    options?: TReadOptions
  ): Promise<Relay | null> {
    if (!isUuidV4(identityId) || !isUuidV4(orgId)) return null;
    try {
      return toRelay(await this.connection.reader(options)(TableName.Relay).where({ identityId, orgId }).first());
    } catch (error) {
      throw new DatabaseError({ error, name: "FindRelayByIdentity" });
    }
  }

  async list({ orgId }: TRelayListFilter, options?: TReadOptions): Promise<Relay[]> {
    if (orgId !== null && !isUuidV4(orgId)) return [];
    try {
      const rows = (await scopeToOrg(this.connection.reader(options)(TableName.Relay), orgId)) as TRelays[];
      return rows.map((row) => Relay.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListRelays" });
    }
  }

  // Same rule as Relay.isHeartbeatStale.
  async listHeartbeatStale(options?: TReadOptions): Promise<Relay[]> {
    try {
      const knex = this.connection.reader(options);
      const staleBefore = new Date(Date.now() - Relay.HEARTBEAT_STALE_AFTER_MS);
      const rows = await knex(TableName.Relay)
        .whereNotNull(`${TableName.Relay}.heartbeat`)
        .where(`${TableName.Relay}.heartbeat`, "<", staleBefore)
        .where((qb) => {
          void qb
            .whereNull(`${TableName.Relay}.healthAlertedAt`)
            .orWhere(`${TableName.Relay}.healthAlertedAt`, "<", knex.ref("heartbeat").withSchema(TableName.Relay));
        });
      return rows.map((row) => Relay.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListHeartbeatStaleRelays" });
    }
  }

  async insert(relay: Relay): Promise<void> {
    try {
      await this.connection.writer()(TableName.Relay).insert(relay.toJSON());
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) {
        throw new RuleViolationError({ message: `A relay named "${relay.name}" already exists`, cause: error });
      }
      throw new DatabaseError({ error, name: "InsertRelay" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    if (!isUuidV4(rootOrgId)) return 0;
    try {
      const reader = this.connection.reader(options);
      const result = (await reader(TableName.Relay)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count("id")
        .first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountRelaysInOrgTree" });
    }
  }

  async updateHost(id: string, host: string): Promise<Relay | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = await this.connection.writer()(TableName.Relay).where({ id }).update({ host }).returning("*");
      return toRelay(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateRelayHost" });
    }
  }

  async recordHeartbeat(id: string, at: Date): Promise<void> {
    if (!isUuidV4(id)) return;
    try {
      await this.connection.writer()(TableName.Relay).where({ id }).update({ heartbeat: at });
    } catch (error) {
      throw new DatabaseError({ error, name: "RecordRelayHeartbeat" });
    }
  }

  async markHealthAlerted(ids: string[], at: Date): Promise<void> {
    const relayIds = ids.filter((id) => isUuidV4(id));
    if (!relayIds.length) return;
    try {
      const knex = this.connection.writer();
      await knex(TableName.Relay)
        .where(inList(knex, `${TableName.Relay}.id`, relayIds, "uuid"))
        .update({ healthAlertedAt: at });
    } catch (error) {
      throw new DatabaseError({ error, name: "MarkRelaysHealthAlerted" });
    }
  }

  async bumpTokenVersion(id: string): Promise<number | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = await this.connection
        .writer()(TableName.Relay)
        .where({ id })
        .update({ heartbeat: null })
        .increment("tokenVersion", 1)
        .returning("tokenVersion");
      return row ? (row as { tokenVersion: number }).tokenVersion : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "BumpRelayTokenVersion" });
    }
  }

  async delete(id: string): Promise<Relay | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = await this.connection.writer()(TableName.Relay).where({ id }).delete().returning("*");
      return toRelay(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteRelay" });
    }
  }
}
