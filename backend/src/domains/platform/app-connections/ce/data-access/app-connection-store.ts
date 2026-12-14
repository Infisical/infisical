import { TableName, TAppConnections } from "@app/db/schemas";
import { inList, TReadOptions, toCount, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { AppConnectionCredentialRotationStatus } from "../models/credential-rotation/app-connection-credential-rotation-enums";
import { AppConnectionCredentialRotationRotateAtUtcSchema } from "../models/credential-rotation/app-connection-credential-rotation-schemas";
import {
  TAppConnectionListing,
  TAppConnectionStore,
  TConnectionListingFilter,
  TGatewayConnectionSummary
} from "../services/dependencies";

const toRecord = (row: TAppConnections): TAppConnectionRecord => ({
  id: row.id,
  name: row.name,
  description: row.description ?? null,
  app: row.app as AppConnectionProvider,
  method: row.method,
  encryptedCredentials: row.encryptedCredentials,
  encryptedConfiguration: row.encryptedConfiguration ?? null,
  version: row.version,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  gatewayId: row.gatewayId ?? null,
  gatewayPoolId: row.gatewayPoolId ?? null,
  isPlatformManagedCredentials: row.isPlatformManagedCredentials ?? null,
  isAutoRotationEnabled: row.isAutoRotationEnabled,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

const toModel = (row: TAppConnections) => AppConnection.restore(toRecord(row));

export class AppConnectionStore implements TAppConnectionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<AppConnection | null> {
    try {
      const row = await this.connection.reader(options)(TableName.AppConnection).where({ id }).first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: findById" });
    }
  }

  async findByIds(
    ids: string[],
    filter: { orgId?: string; provider?: AppConnectionProvider } = {},
    options?: TReadOptions
  ): Promise<AppConnection[]> {
    if (ids.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.AppConnection).where(inList(knex, `${TableName.AppConnection}.id`, ids, "uuid"));
      if (filter.orgId) void query.where({ orgId: filter.orgId });
      if (filter.provider) void query.where({ app: filter.provider });
      return (await query).map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: findByIds" });
    }
  }

  async findByName(
    { name, orgId, projectId }: { name: string; orgId: string; projectId?: string },
    options?: TReadOptions
  ): Promise<AppConnection | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.AppConnection)
        .where(projectId ? { name, projectId } : { name, orgId, projectId: null })
        .first();
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: findByName" });
    }
  }

  async listByProvider(
    filter: { provider: AppConnectionProvider } & ({ projectId: string } | { orgId: string }),
    options?: TReadOptions
  ): Promise<AppConnection[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.AppConnection)
        .where(
          "projectId" in filter
            ? { app: filter.provider, projectId: filter.projectId }
            : { app: filter.provider, orgId: filter.orgId, projectId: null }
        );
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: listByProvider" });
    }
  }

  async listWithDetails(filter: TConnectionListingFilter, options?: TReadOptions): Promise<TAppConnectionListing[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.AppConnection)
        .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .leftJoin(
          TableName.AppConnectionCredentialRotation,
          `${TableName.AppConnection}.id`,
          `${TableName.AppConnectionCredentialRotation}.connectionId`
        )
        .where(
          "projectId" in filter ? `${TableName.AppConnection}.projectId` : `${TableName.AppConnection}.orgId`,
          "projectId" in filter ? filter.projectId : filter.orgId
        )
        .select(selectAllTableCols(TableName.AppConnection))
        .select(
          knex.ref("rotationInterval").withSchema(TableName.AppConnectionCredentialRotation).as("rotationInterval"),
          knex.ref("rotateAtUtc").withSchema(TableName.AppConnectionCredentialRotation).as("rotateAtUtc"),
          knex.ref("rotationStatus").withSchema(TableName.AppConnectionCredentialRotation).as("rotationStatus"),
          knex
            .ref("encryptedLastRotationMessage")
            .withSchema(TableName.AppConnectionCredentialRotation)
            .as("encryptedLastRotationMessage"),
          knex.ref("nextRotationAt").withSchema(TableName.AppConnectionCredentialRotation).as("nextRotationAt"),
          knex.ref("name").withSchema(TableName.Project).as("projectName"),
          knex.ref("type").withSchema(TableName.Project).as("projectType"),
          knex.ref("slug").withSchema(TableName.Project).as("projectSlug")
        );
      if (filter.provider) void query.where(`${TableName.AppConnection}.app`, filter.provider);

      const rows = await query;

      return rows.map(
        ({
          projectName,
          projectSlug,
          projectType,
          rotationInterval,
          rotateAtUtc,
          rotationStatus,
          encryptedLastRotationMessage,
          nextRotationAt,
          ...row
        }) => {
          const schedule = rotateAtUtc
            ? AppConnectionCredentialRotationRotateAtUtcSchema.safeParse(rotateAtUtc)
            : undefined;

          return {
            ...toRecord(row),
            rotation: schedule?.success
              ? {
                  rotationInterval,
                  nextRotationAt,
                  encryptedLastRotationMessage,
                  rotationStatus: rotationStatus as AppConnectionCredentialRotationStatus,
                  rotateAtUtc: schedule.data
                }
              : undefined,
            project: row.projectId
              ? { id: row.projectId, name: projectName, type: projectType, slug: projectSlug }
              : null
          };
        }
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: listWithDetails" });
    }
  }

  async insert(connection: AppConnection): Promise<AppConnection> {
    try {
      // The database sets the timestamps, so they follow its clock and not this pod's.
      const { createdAt, updatedAt, ...columns } = connection.toJSON();
      const [row] = await this.connection.writer()(TableName.AppConnection).insert(columns).returning("*");
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: insert" });
    }
  }

  async save(connection: AppConnection): Promise<AppConnection | null> {
    try {
      // orgId is always written, so a save with nothing changed still moves updatedAt.
      const [row] = await this.connection
        .writer()(TableName.AppConnection)
        .where({ id: connection.id })
        .update({ orgId: connection.orgId, ...connection.pendingChanges() })
        .returning("*");
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: save" });
    }
  }

  async replaceCredentials(
    id: string,
    encryptedCredentials: Buffer,
    condition: { ifCurrent?: Buffer } = {}
  ): Promise<void> {
    try {
      const query = this.connection.writer()(TableName.AppConnection).where({ id });
      if (condition.ifCurrent) void query.where({ encryptedCredentials: condition.ifCurrent });
      await query.update({ encryptedCredentials });
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: replaceCredentials" });
    }
  }

  async setAutoRotation(id: string, isAutoRotationEnabled: boolean): Promise<void> {
    try {
      await this.connection.writer()(TableName.AppConnection).where({ id }).update({ isAutoRotationEnabled });
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: setAutoRotation" });
    }
  }

  async delete(connection: AppConnection): Promise<AppConnection | null> {
    try {
      const knex = this.connection.writer();
      // Deferred foreign keys are checked here, so a connection still in use is refused by this statement and
      // the caller can name what uses it.
      await knex.raw("SET CONSTRAINTS ALL IMMEDIATE");
      const [row] = await knex(TableName.AppConnection).where({ id: connection.id }).delete().returning("*");
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: delete" });
    }
  }

  async lockForUpdate(id: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.AppConnection).where({ id }).forUpdate().first("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: lockForUpdate" });
    }
  }

  async lockExistingForKeyShare(ids: string[]): Promise<string[]> {
    try {
      const rows = await this.connection
        .writer()(TableName.AppConnection)
        .whereIn("id", ids)
        .orderBy("id")
        .forKeyShare()
        .select("id");
      return rows.map(({ id }) => id);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: lockExistingForKeyShare" });
    }
  }

  async listByGateway(
    target: { gatewayId: string } | { gatewayPoolId: string },
    options?: TReadOptions
  ): Promise<TGatewayConnectionSummary[]> {
    try {
      const knex = this.connection.reader(options);
      return await knex(TableName.AppConnection)
        .leftJoin(TableName.Project, `${TableName.AppConnection}.projectId`, `${TableName.Project}.id`)
        .where(
          "gatewayId" in target ? `${TableName.AppConnection}.gatewayId` : `${TableName.AppConnection}.gatewayPoolId`,
          "gatewayId" in target ? target.gatewayId : target.gatewayPoolId
        )
        .select(
          knex.ref("id").withSchema(TableName.AppConnection),
          knex.ref("name").withSchema(TableName.AppConnection),
          knex.ref("app").withSchema(TableName.AppConnection),
          knex.ref("projectId").withSchema(TableName.AppConnection),
          knex.ref("name").withSchema(TableName.Project).as("projectName")
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: listByGateway" });
    }
  }

  async countByGateway(
    target: { gatewayId: string } | { gatewayPoolId: string },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const result = await this.connection
        .reader(options)(TableName.AppConnection)
        .where("gatewayId" in target ? { gatewayId: target.gatewayId } : { gatewayPoolId: target.gatewayPoolId })
        .count("id")
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: countByGateway" });
    }
  }

  // Which GitHub App a connection uses is mirrored from its encrypted credentials, so usage can be counted and a
  // delete of the app blocked without decrypting, and so the foreign key rejects a create racing that delete.
  // A null app means the connection uses the instance's shared app, which has no link row.
  async linkGitHubApp(connectionId: string, gitHubAppId: string | null): Promise<void> {
    try {
      const knex = this.connection.writer();
      if (!gitHubAppId) {
        await knex(TableName.GitHubAppConnection).where({ appConnectionId: connectionId }).delete();
        return;
      }
      await knex(TableName.GitHubAppConnection)
        .insert({ appConnectionId: connectionId, githubAppId: gitHubAppId })
        .onConflict("appConnectionId")
        .merge();
    } catch (error) {
      throw new DatabaseError({ error, name: "AppConnection: linkGitHubApp" });
    }
  }
}
