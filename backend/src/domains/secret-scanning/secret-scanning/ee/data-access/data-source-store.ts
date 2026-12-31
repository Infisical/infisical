import { Knex } from "knex";

import { TableName, TSecretScanningDataSources, TSecretScanningDataSourcesUpdate } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";

import { DataSource, TDataSourceRecord, TDataSourceSettingsChanges } from "../models/data-source";
import { Scan } from "../models/scan";
import {
  SecretScanningDataSource,
  SecretScanningFindingStatus,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { TDataSourceDetails, TDataSourceStore } from "../services/dependencies";
import { selectLocationsOfFinding } from "./finding-queries";

const pgCode = (error: unknown) => (error as { code?: string } | undefined)?.code;

const toDataSource = (row: TSecretScanningDataSources) => DataSource.restore(row as TDataSourceRecord);

const goneError = (id: string) => new Error(`Secret Scanning Data Source with ID "${id}" no longer exists`);

type TDataSourceScanRow = TSecretScanningDataSources & {
  scanId: string | null;
  scanStatus: SecretScanningScanStatus;
  scanStatusMessage: string | null;
  scanCreatedAt: Date;
  scanStartedAt: Date | null;
};

const connectedDataSources = (
  db: Knex,
  { projectId, type }: { projectId: string; type?: SecretScanningDataSource }
) => {
  const query = db(TableName.SecretScanningDataSource)
    .where(`${TableName.SecretScanningDataSource}.projectId`, projectId)
    .whereNotNull(`${TableName.SecretScanningDataSource}.connectionId`)
    .select(selectAllTableCols(TableName.SecretScanningDataSource));
  if (type) void query.where(`${TableName.SecretScanningDataSource}.type`, type);
  return query;
};

const countResources = async (db: Knex, dataSourceIds: string[]): Promise<Map<string, number>> => {
  const rows = (await db(TableName.SecretScanningResource)
    .whereIn("dataSourceId", dataSourceIds)
    .groupBy("dataSourceId")
    .select("dataSourceId")
    .count({ count: "*" })) as { dataSourceId: string; count: string }[];
  return new Map(rows.map(({ dataSourceId, count }) => [dataSourceId, toCount(count)]));
};

// A finding counts once in each data source that holds it, or in the one it names when it has no locations.
const countUnresolvedFindings = async (db: Knex, dataSourceIds: string[]): Promise<Map<string, number>> => {
  const [located, unlocated] = (await Promise.all([
    db(TableName.SecretScanningFindingLocation)
      .join(
        TableName.SecretScanningFinding,
        `${TableName.SecretScanningFinding}.id`,
        `${TableName.SecretScanningFindingLocation}.findingId`
      )
      .join(
        TableName.SecretScanningResource,
        `${TableName.SecretScanningResource}.id`,
        `${TableName.SecretScanningFindingLocation}.resourceId`
      )
      .whereIn(`${TableName.SecretScanningResource}.dataSourceId`, dataSourceIds)
      .where(`${TableName.SecretScanningFinding}.status`, SecretScanningFindingStatus.Unresolved)
      .groupBy(`${TableName.SecretScanningResource}.dataSourceId`)
      .select(`${TableName.SecretScanningResource}.dataSourceId`)
      .countDistinct({ count: `${TableName.SecretScanningFinding}.id` }),
    db(TableName.SecretScanningFinding)
      .join(
        TableName.SecretScanningResource,
        `${TableName.SecretScanningResource}.id`,
        `${TableName.SecretScanningFinding}.resourceId`
      )
      .whereIn(`${TableName.SecretScanningResource}.dataSourceId`, dataSourceIds)
      .where(`${TableName.SecretScanningFinding}.status`, SecretScanningFindingStatus.Unresolved)
      .whereNotExists((subQuery) => selectLocationsOfFinding(subQuery))
      .groupBy(`${TableName.SecretScanningResource}.dataSourceId`)
      .select(`${TableName.SecretScanningResource}.dataSourceId`)
      .count({ count: "*" })
  ])) as { dataSourceId: string; count: string }[][];

  const countById = new Map<string, number>();
  [...located, ...unlocated].forEach(({ dataSourceId, count }) =>
    countById.set(dataSourceId, (countById.get(dataSourceId) ?? 0) + toCount(count))
  );
  return countById;
};

export class DataSourceStore implements TDataSourceStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<DataSource | null> {
    return this.findOne({ id }, "FindSecretScanningDataSourceById", options);
  }

  async findByIdAndType(
    { id, type }: { id: string; type: SecretScanningDataSource },
    options?: TReadOptions
  ): Promise<DataSource | null> {
    return this.findOne({ id, type }, "FindSecretScanningDataSourceByIdAndType", options);
  }

  async findByName(
    { projectId, name }: { projectId: string; name: string },
    options?: TReadOptions
  ): Promise<DataSource | null> {
    return this.findOne({ projectId, name }, "FindSecretScanningDataSourceByName", options);
  }

  async findByConnectionId(connectionId: string, options?: TReadOptions): Promise<DataSource | null> {
    return this.findOne({ connectionId }, "FindSecretScanningDataSourceByConnectionId", options);
  }

  async findByGitHubInstallationId(installationId: string, options?: TReadOptions): Promise<DataSource | null> {
    return this.findOne(
      { externalId: installationId, type: SecretScanningDataSource.GitHub },
      "FindSecretScanningDataSourceByGitHubInstallationId",
      options
    );
  }

  async listByProjectId(
    { projectId, type }: { projectId: string; type?: SecretScanningDataSource },
    options?: TReadOptions
  ): Promise<DataSource[]> {
    try {
      const rows = await connectedDataSources(this.connection.reader(options), { projectId, type });
      return rows.map(toDataSource);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningDataSourcesByProjectId" });
    }
  }

  async listWithDetailsByProjectId(
    { projectId, type }: { projectId: string; type?: SecretScanningDataSource },
    options?: TReadOptions
  ): Promise<{ dataSource: DataSource; details: TDataSourceDetails }[]> {
    try {
      const db = this.connection.reader(options);
      const rows = (await connectedDataSources(db, { projectId, type })
        .leftJoin(
          TableName.SecretScanningResource,
          `${TableName.SecretScanningResource}.dataSourceId`,
          `${TableName.SecretScanningDataSource}.id`
        )
        .leftJoin(
          TableName.SecretScanningScan,
          `${TableName.SecretScanningScan}.resourceId`,
          `${TableName.SecretScanningResource}.id`
        )
        .select(
          db.ref("id").withSchema(TableName.SecretScanningScan).as("scanId"),
          db.ref("status").withSchema(TableName.SecretScanningScan).as("scanStatus"),
          db.ref("statusMessage").withSchema(TableName.SecretScanningScan).as("scanStatusMessage"),
          db.ref("createdAt").withSchema(TableName.SecretScanningScan).as("scanCreatedAt"),
          db.ref("startedAt").withSchema(TableName.SecretScanningScan).as("scanStartedAt")
        )) as unknown as TDataSourceScanRow[];

      if (!rows.length) return [];

      const dataSources = sqlNestRelationships({
        data: rows,
        key: "id",
        parentMapper: (row) => ({ dataSource: toDataSource(row) }),
        childrenMapper: [
          {
            key: "scanId",
            label: "scans" as const,
            mapper: ({ scanCreatedAt, scanStartedAt, scanStatus, scanStatusMessage }) => ({
              createdAt: scanCreatedAt,
              startedAt: scanStartedAt,
              status: scanStatus,
              statusMessage: scanStatusMessage
            })
          }
        ]
      });

      const dataSourceIds = dataSources.map(({ dataSource }) => dataSource.id);
      const [resourceCountById, unresolvedFindingCountById] = await Promise.all([
        countResources(db, dataSourceIds),
        countUnresolvedFindings(db, dataSourceIds)
      ]);

      return dataSources.map(({ dataSource, scans }) => {
        return {
          dataSource,
          details: {
            ...Scan.summarize(scans),
            unresolvedFindings: scans.length ? (unresolvedFindingCountById.get(dataSource.id) ?? 0) : null,
            resourceCount: resourceCountById.get(dataSource.id) ?? 0
          }
        };
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningDataSourcesWithDetails" });
    }
  }

  // Like findNamesInOrg, includes a data source with no connection: an alert on one still shows and names it.
  async listByIds(
    { projectId, ids }: { projectId: string; ids: string[] },
    options?: TReadOptions
  ): Promise<DataSource[]> {
    if (!ids.length) return [];
    try {
      const rows = await this.connection
        .reader(options)(TableName.SecretScanningDataSource)
        .whereIn("id", ids)
        .where({ projectId });
      return rows.map(toDataSource);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningDataSourcesByIds" });
    }
  }

  async findNamesInOrg(
    { orgId, ids }: { orgId: string; ids: string[] },
    options?: TReadOptions
  ): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.SecretScanningDataSource)
        .join(TableName.Project, `${TableName.SecretScanningDataSource}.projectId`, `${TableName.Project}.id`)
        .whereIn(`${TableName.SecretScanningDataSource}.id`, ids)
        .where(`${TableName.Project}.orgId`, orgId)
        .select(
          db.ref("id").withSchema(TableName.SecretScanningDataSource),
          db.ref("name").withSchema(TableName.SecretScanningDataSource)
        )) as { id: string; name: string }[];
      return new Map(rows.map(({ id, name }) => [id, name]));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningDataSourceNamesInOrg" });
    }
  }

  async insert(dataSource: DataSource): Promise<DataSource> {
    try {
      const { createdAt, updatedAt, ...columns } = dataSource.toJSON();
      const [row] = await this.connection.writer()(TableName.SecretScanningDataSource).insert(columns).returning("*");
      return toDataSource(row);
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw DataSource.nameTaken(dataSource);
      throw new DatabaseError({ error, name: "InsertSecretScanningDataSource" });
    }
  }

  async saveSettings(
    { id, name, projectId }: DataSource,
    changes: TDataSourceSettingsChanges & { encryptedCredentials?: Buffer | null }
  ): Promise<DataSource | null> {
    try {
      return await this.update(id, changes);
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) {
        throw DataSource.nameTaken({ name: changes.name ?? name, projectId });
      }
      throw new DatabaseError({ error, name: "SaveSecretScanningDataSourceSettings" });
    }
  }

  async saveCredentials({
    dataSourceId,
    encryptedCredentials
  }: {
    dataSourceId: string;
    encryptedCredentials: Buffer;
  }): Promise<void> {
    let saved: DataSource | null;
    try {
      saved = await this.update(dataSourceId, { encryptedCredentials });
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveSecretScanningDataSourceCredentials" });
    }
    if (!saved) throw goneError(dataSourceId);
  }

  async markDisconnected(dataSourceId: string): Promise<void> {
    let saved: DataSource | null;
    try {
      saved = await this.update(dataSourceId, { isDisconnected: true });
    } catch (error) {
      throw new DatabaseError({ error, name: "MarkSecretScanningDataSourceDisconnected" });
    }
    if (!saved) throw goneError(dataSourceId);
  }

  async deleteById(id: string): Promise<void> {
    let deleted: number;
    try {
      deleted = await this.connection.writer()(TableName.SecretScanningDataSource).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteSecretScanningDataSource" });
    }
    if (!deleted) throw goneError(id);
  }

  private async findOne(
    filter: Partial<
      Pick<TSecretScanningDataSources, "id" | "type" | "projectId" | "name" | "connectionId" | "externalId">
    >,
    errorName: string,
    options?: TReadOptions
  ): Promise<DataSource | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.SecretScanningDataSource)
        .where(filter)
        .whereNotNull("connectionId")
        .first();
      return row ? toDataSource(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: errorName });
    }
  }

  private async update(id: string, columns: TSecretScanningDataSourcesUpdate): Promise<DataSource | null> {
    const [row] = await this.connection
      .writer()(TableName.SecretScanningDataSource)
      .where({ id })
      .update(columns)
      .returning("*");
    return row ? toDataSource(row) : null;
  }
}
