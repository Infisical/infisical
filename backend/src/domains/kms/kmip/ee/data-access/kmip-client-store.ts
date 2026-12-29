import { ProjectType, TableName, TKmipClients } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { selectAllTableCols } from "@app/lib/knex";

import { KmipClient } from "../models/kmip-client";
import { TKmipClientChanges, TKmipClientStore, TListKmipClientsQuery } from "../services/dependencies";

const toModel = (row: TKmipClients | undefined): KmipClient | null => (row ? KmipClient.restore(row) : null);

export class KmipClientStore implements TKmipClientStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<KmipClient | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.KmipClient).where({ id }).first()) as
        | TKmipClients
        | undefined;
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipClientById" });
    }
  }

  async findInProject(
    { id, projectId }: { id: string; projectId: string },
    options?: TReadOptions
  ): Promise<KmipClient | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.KmipClient)
        .join(TableName.Project, `${TableName.Project}.id`, `${TableName.KmipClient}.projectId`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .where(`${TableName.KmipClient}.projectId`, projectId)
        .where(`${TableName.KmipClient}.id`, id)
        .select(selectAllTableCols(TableName.KmipClient))
        .first()) as TKmipClients | undefined;
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipClientInProject" });
    }
  }

  async findInProjectWithOrg(
    { id, projectId }: { id: string; projectId: string },
    options?: TReadOptions
  ): Promise<{ kmipClient: KmipClient; orgId: string } | null> {
    try {
      const db = this.connection.reader(options);
      const row = (await db(TableName.KmipClient)
        .join(TableName.Project, `${TableName.Project}.id`, `${TableName.KmipClient}.projectId`)
        .join(TableName.Organization, `${TableName.Organization}.id`, `${TableName.Project}.orgId`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .where(`${TableName.KmipClient}.projectId`, projectId)
        .where(`${TableName.KmipClient}.id`, id)
        .select(selectAllTableCols(TableName.KmipClient))
        .select(db.ref("id").withSchema(TableName.Organization).as("orgId"))
        .first()) as (TKmipClients & { orgId: string }) | undefined;
      return row ? { kmipClient: KmipClient.restore(row), orgId: row.orgId } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipClientInProjectWithOrg" });
    }
  }

  async listByProject(
    { projectId, offset, limit, orderBy, orderDirection, search }: TListKmipClientsQuery,
    options?: TReadOptions
  ): Promise<{ kmipClients: KmipClient[]; totalCount: number }> {
    try {
      const db = this.connection.reader(options);
      const matching = db(TableName.KmipClient).where({ projectId });
      if (search) void matching.whereILike("name", `%${sanitizeSqlLikeString(search)}%`);

      const rows = await matching
        .clone()
        .select<(TKmipClients & { total_count: string })[]>(
          selectAllTableCols(TableName.KmipClient),
          db.raw("count(*) OVER() as total_count")
        )
        .orderBy(orderBy, orderDirection)
        .limit(limit)
        .offset(offset);

      // The window count rides on the page's rows, so a page past the last client has nothing to read it from.
      if (rows.length === 0 && offset > 0) {
        const [{ count }] = (await matching.count("id as count")) as { count: string }[];
        return { kmipClients: [], totalCount: toCount(count) };
      }
      return { kmipClients: rows.map((row) => KmipClient.restore(row)), totalCount: toCount(rows[0]?.total_count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListKmipClientsByProject" });
    }
  }

  async countInOrg(orgId: string, options?: TReadOptions): Promise<number> {
    try {
      const result = (await this.connection
        .reader(options)(TableName.KmipClient)
        .join(TableName.Project, `${TableName.KmipClient}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .where(`${TableName.Project}.type`, ProjectType.KMS)
        .count(`${TableName.KmipClient}.id as count`)
        .first()) as { count: string } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountKmipClientsInOrg" });
    }
  }

  async insert(kmipClient: KmipClient): Promise<void> {
    try {
      await this.connection.writer()(TableName.KmipClient).insert(kmipClient.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertKmipClient" });
    }
  }

  async update(id: string, { name, description, permissions }: TKmipClientChanges): Promise<KmipClient | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.KmipClient)
        .where({ id })
        .update({ name, description, permissions })
        .returning("*")) as TKmipClients[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateKmipClient" });
    }
  }

  async delete(id: string): Promise<KmipClient | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.KmipClient)
        .where({ id })
        .delete()
        .returning("*")) as TKmipClients[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteKmipClient" });
    }
  }
}
