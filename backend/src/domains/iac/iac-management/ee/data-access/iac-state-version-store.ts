import { TableName } from "@app/db/schemas";
import { TIacStateVersions } from "@app/db/schemas/iac-state-versions";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IacStateVersion } from "../models/iac-state-version";
import { TIacStackRef, TIacStateVersionStore } from "../services/dependencies";

const COLUMNS = [
  "id",
  "projectId",
  "stackId",
  "version",
  "runId",
  "createdByUserId",
  "checksum",
  "lineage",
  "resourceCount",
  "sizeBytes",
  "createdAt"
] as const;

type TVersionRow = Pick<TIacStateVersions, (typeof COLUMNS)[number]>;

const toModel = (row: TVersionRow) =>
  IacStateVersion.restore({
    id: row.id,
    projectId: row.projectId,
    stackId: row.stackId,
    version: row.version,
    runId: row.runId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    checksum: row.checksum,
    lineage: row.lineage,
    resourceCount: row.resourceCount,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt
  });

export class IacStateVersionStore implements TIacStateVersionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(
    { projectId, stackId }: TIacStackRef,
    id: string,
    options?: TReadOptions
  ): Promise<IacStateVersion | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacStateVersion)
        .where({ projectId, stackId, id })
        .first<TVersionRow>(...COLUMNS);
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStateVersion: findById" });
    }
  }

  async findLatestVersionNumber(stackId: string): Promise<number> {
    try {
      const row = await this.connection
        .writer()(TableName.IacStateVersion)
        .where({ stackId })
        .max<{ max: number | null }>("version as max")
        .first();
      return row?.max ?? 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStateVersion: findLatestVersionNumber" });
    }
  }

  async list(
    { projectId, stackId, limit, offset }: TIacStackRef & { limit: number; offset: number },
    options?: TReadOptions
  ): Promise<{ versions: IacStateVersion[]; totalCount: number }> {
    try {
      const reader = this.connection.reader(options);
      const [rows, [count]] = await Promise.all([
        reader(TableName.IacStateVersion)
          .where({ projectId, stackId })
          .orderBy("version", "desc")
          .limit(limit)
          .offset(offset)
          .select<TVersionRow[]>(...COLUMNS),
        reader(TableName.IacStateVersion).where({ projectId, stackId }).count<{ count: string }[]>("* as count")
      ]);
      return { versions: rows.map(toModel), totalCount: Number(count.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStateVersion: list" });
    }
  }

  async findEncryptedState(id: string, options?: TReadOptions): Promise<Buffer | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacStateVersion)
        .where({ id })
        .first("encryptedState");
      return row?.encryptedState ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStateVersion: findEncryptedState" });
    }
  }

  async findEncryptedSummary(id: string, options?: TReadOptions): Promise<Buffer | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.IacStateVersion)
        .where({ id })
        .first("encryptedSummary");
      return row?.encryptedSummary ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStateVersion: findEncryptedSummary" });
    }
  }

  async insert(version: IacStateVersion, encrypted: { state: Buffer; summary: Buffer }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.IacStateVersion)
        .insert({ ...version.toJSON(), encryptedState: encrypted.state, encryptedSummary: encrypted.summary });
    } catch (error) {
      throw new DatabaseError({ error, name: "IacStateVersion: insert" });
    }
  }
}
