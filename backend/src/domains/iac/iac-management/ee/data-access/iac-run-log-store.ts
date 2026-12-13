import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TIacRunLogChunk, TIacRunLogStore } from "../services/dependencies";

export class IacRunLogStore implements TIacRunLogStore {
  constructor(private readonly connection: TStoreConnection) {}

  async append(jobId: string, encryptedChunk: Buffer): Promise<void> {
    try {
      await this.connection.writer()(TableName.IacRunLog).insert({ jobId, encryptedChunk });
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunLog: append" });
    }
  }

  async listByRunId(
    { runId, afterId, limit }: { runId: string; afterId: string | null; limit: number },
    options?: TReadOptions
  ): Promise<TIacRunLogChunk[]> {
    try {
      const log = TableName.IacRunLog;
      const query = this.connection
        .reader(options)(log)
        .join(TableName.IacRunJob, `${TableName.IacRunJob}.id`, `${log}.jobId`)
        .where(`${TableName.IacRunJob}.runId`, runId)
        .orderBy(`${log}.id`)
        .limit(limit)
        .select<{ id: string | number; jobId: string; encryptedChunk: Buffer }[]>(
          `${log}.id`,
          `${log}.jobId`,
          `${log}.encryptedChunk`
        );
      if (afterId) void query.andWhere(`${log}.id`, ">", afterId);
      const rows = await query;
      return rows.map((row) => ({ id: String(row.id), jobId: row.jobId, encryptedChunk: row.encryptedChunk }));
    } catch (error) {
      throw new DatabaseError({ error, name: "IacRunLog: listByRunId" });
    }
  }
}
