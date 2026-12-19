import { TableName, TAuditLogStreams } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { AuditLogStream } from "../models/audit-log-stream";
import { TStreamFiltersRecord } from "../models/stream-filters";
import { TAuditLogStreamChange, TAuditLogStreamStore } from "../services/dependencies";

const restore = (row: TAuditLogStreams) =>
  AuditLogStream.restore({
    id: row.id,
    orgId: row.orgId,
    provider: row.provider,
    encryptedCredentials: row.encryptedCredentials,
    streamMode: row.streamMode,
    filters: (row.filters as TStreamFiltersRecord | null | undefined) ?? null,
    failingSince: row.failingSince ?? null,
    lastDeliveryError: row.lastDeliveryError ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

export class AuditLogStreamStore implements TAuditLogStreamStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(stream: AuditLogStream): Promise<AuditLogStream> {
    try {
      const { createdAt, updatedAt, ...columns } = stream.toJSON();
      const [row] = (await this.connection
        .writer()(TableName.AuditLogStream)
        .insert(columns)
        .returning("*")) as TAuditLogStreams[];
      return restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertAuditLogStream" });
    }
  }

  async update(id: string, { encryptedCredentials, streamMode, filters }: TAuditLogStreamChange) {
    try {
      const [row] = (await this.connection
        .writer()(TableName.AuditLogStream)
        .where({ id })
        .update({
          encryptedCredentials,
          failingSince: null,
          lastDeliveryError: null,
          ...(streamMode && { streamMode }),
          ...(filters !== undefined && { filters })
        })
        .returning("*")) as TAuditLogStreams[];
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateAuditLogStream" });
    }
  }

  async deleteById(id: string) {
    try {
      const [row] = (await this.connection
        .writer()(TableName.AuditLogStream)
        .where({ id })
        .delete()
        .returning("*")) as TAuditLogStreams[];
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteAuditLogStream" });
    }
  }

  async findById(id: string, options?: TReadOptions) {
    try {
      const row = (await this.connection.reader(options)(TableName.AuditLogStream).where({ id }).first()) as
        | TAuditLogStreams
        | undefined;
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAuditLogStreamById" });
    }
  }

  async findByIdForUpdate(id: string) {
    try {
      const row = (await this.connection.writer()(TableName.AuditLogStream).where({ id }).forUpdate().first()) as
        | TAuditLogStreams
        | undefined;
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAuditLogStreamForUpdate" });
    }
  }

  async findManyInOrg({ ids, orgId }: { ids: string[]; orgId: string }, options?: TReadOptions) {
    if (ids.length === 0) return [];
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.AuditLogStream)
        .where(inList(db, "id", ids, "uuid"))
        .where({ orgId })) as TAuditLogStreams[];
      return rows.map(restore);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAuditLogStreamsInOrg" });
    }
  }

  async findManyByIds(ids: string[], options?: TReadOptions) {
    if (ids.length === 0) return [];
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.AuditLogStream).where(inList(db, "id", ids, "uuid"))) as TAuditLogStreams[];
      return rows.map(restore);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAuditLogStreamsByIds" });
    }
  }

  async listByOrg(orgId: string, options?: TReadOptions) {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.AuditLogStream)
        .where({ orgId })) as TAuditLogStreams[];
      return rows.map(restore);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListAuditLogStreamsByOrg" });
    }
  }

  async listByOrgIds(orgIds: string[], options?: TReadOptions) {
    if (orgIds.length === 0) return [];
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.AuditLogStream).where(
        inList(db, "orgId", orgIds, "uuid")
      )) as TAuditLogStreams[];
      return rows.map(restore);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListAuditLogStreamsByOrgIds" });
    }
  }

  async markFailing({ streamId, errorMessage }: { streamId: string; errorMessage: string }) {
    try {
      const db = this.connection.writer();
      const [row] = await db(TableName.AuditLogStream)
        .where("id", streamId)
        .whereNull("failingSince")
        .update({ failingSince: new Date(), lastDeliveryError: errorMessage })
        .returning<{ failingSince: Date }[]>("failingSince");
      if (row) return row.failingSince;

      // Guarded so a credential update that cleared the health fields between the two statements is not undone,
      // since clearFailing would then never clear the stale error.
      await db(TableName.AuditLogStream)
        .where("id", streamId)
        .whereNotNull("failingSince")
        .update({ lastDeliveryError: errorMessage });
      return null;
    } catch (error) {
      throw new DatabaseError({ error, name: "MarkAuditLogStreamFailing" });
    }
  }

  async clearFailing(streamId: string) {
    try {
      await this.connection
        .writer()(TableName.AuditLogStream)
        .where("id", streamId)
        .whereNotNull("failingSince")
        .update({ failingSince: null, lastDeliveryError: null });
    } catch (error) {
      throw new DatabaseError({ error, name: "ClearAuditLogStreamFailing" });
    }
  }
}
